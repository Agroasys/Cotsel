/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { GatewayError } from '../../errors';
import type { OrderCommandDescription } from './orderCommand';
import {
  ORDER_COMMAND_COLUMNS,
  orderScope as scope,
  readOrderCommand,
  type OrderCommand,
  type OrderCommandRow,
  type OrderScope,
} from './orderCommandRow';

export const FUNDED_BY = `SELECT 1 FROM order_v2_commands WHERE chain_id=$1 AND escrow_address=$2 AND order_key=$3
 AND owner_service_id=$4 AND action='fund_order' AND state='finalized'
 AND evidence->'binding'->>'agreementDigest'=$5 LIMIT 1`;

interface Operation {
  ownerServiceId: string;
  sourceOperationId: string;
}
interface Database {
  withOrder<T>(order: OrderScope, work: (client: PoolClient) => Promise<T>): Promise<T>;
  one(
    client: Pick<PoolClient, 'query'>,
    where: string,
    values: unknown[],
  ): Promise<OrderCommand | null>;
}

const conflict = (message: string) => new GatewayError(409, 'CONFLICT', message);

/** Decides what a request means for the instructions that this service already knows. */
export function createOrderCommandIntake({ withOrder, one }: Database) {
  /** What this operation id stands for. Several ids can stand for one instruction. */
  async function findOperation(
    client: PoolClient,
    described: OrderCommandDescription,
    { ownerServiceId, sourceOperationId }: Operation,
  ): Promise<OrderCommand | null> {
    const same = await one(client, 'owner_service_id=$1 AND source_operation_id=$2', [
      ownerServiceId,
      sourceOperationId,
    ]);
    if (same && same.digest !== described.digest)
      throw conflict('This operation id already belongs to a different instruction');
    return same?.aliasOf ? one(client, 'command_id=$1', [same.aliasOf]) : same;
  }

  async function requireFunding(
    client: PoolClient,
    { instruction, ...order }: OrderCommandDescription,
    ownerServiceId: string,
  ): Promise<void> {
    if ('request' in instruction) return;
    const funded = await client.query(FUNDED_BY, [
      ...scope(order),
      ownerServiceId,
      instruction.binding.agreementDigest,
    ]);
    if (!funded.rowCount) throw conflict('This service has no finalized funding of this order');
  }

  /**
   * The instruction that this operation waits to replace, and whether newer facts came in the meantime. The
   * others that waited for the same one asked earlier than the last of them. A row that was stored as already
   * ended carries no newer facts.
   */
  async function findReplaced(
    client: PoolClient,
    { actionKey }: OrderCommandDescription,
    { ownerServiceId, sourceOperationId }: Operation,
  ): Promise<{ commandId: string; overtaken: boolean } | null> {
    const { rows } = await client.query<{ commandId: string; overtaken: boolean }>(
      `SELECT command_id AS "commandId", (replacements[array_upper(replacements,1)]<>$3 OR EXISTS (
         SELECT 1 FROM order_v2_commands n WHERE n.owner_service_id=$1 AND n.action_key=$2
         AND n.created_at>r.created_at AND NOT n.born_ended AND n.source_operation_id<>ALL(r.replacements))) AS overtaken
       FROM order_v2_commands r WHERE owner_service_id=$1 AND action_key=$2 AND $3=ANY(replacements)`,
      [ownerServiceId, actionKey, sourceOperationId],
    );
    return rows[0] ?? null;
  }

  async function insert(
    client: PoolClient,
    described: OrderCommandDescription,
    operation: Operation,
    receivedAt: number,
    ended?: { reason: string; aliasOf?: string },
  ): Promise<OrderCommand> {
    const { rows } = await client.query<OrderCommandRow>(
      `INSERT INTO order_v2_commands (command_id,owner_service_id,source_operation_id,chain_id,
        escrow_address,order_key,action,action_key,executor,effect,instruction,instruction_digest,
        received_at_chain_time,state,reason,alias_of,born_ended)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING ${ORDER_COMMAND_COLUMNS}`,
      [
        randomUUID(),
        operation.ownerServiceId,
        operation.sourceOperationId,
        ...scope(described),
        described.action,
        described.actionKey,
        described.executor,
        described.effect,
        JSON.stringify(described.instruction),
        described.digest,
        receivedAt,
        ended ? 'withdrawn' : 'waiting',
        ended?.reason ?? null,
        ended?.aliasOf ?? null,
        ended !== undefined,
      ],
    );
    return readOrderCommand(rows[0]);
  }

  const OVERTAKEN = { reason: 'A newer instruction replaced this one before it was recorded' };

  return {
    byOperation: (described: OrderCommandDescription, operation: Operation) =>
      withOrder(described, (client) => findOperation(client, described, operation)),

    /**
     * The first step of a replacement. The Oracle has to rule out the earlier instruction, and no lock can be
     * held for that, so the earlier row remembers who wants to replace it. A repeat of an older request can
     * then never take back a newer one.
     */
    prepareReplacement(
      described: OrderCommandDescription,
      operation: Operation & { chainTime: number },
    ): Promise<{ known: OrderCommand | null; replaces: OrderCommand | null }> {
      const { ownerServiceId, sourceOperationId, chainTime } = operation;
      return withOrder(described, async (client) => {
        const known = await findOperation(client, described, operation);
        if (known) return { known, replaces: null };
        await requireFunding(client, described, ownerServiceId);
        const reserved = await findReplaced(client, described, operation);
        if (reserved?.overtaken)
          return {
            known: await insert(client, described, operation, chainTime, OVERTAKEN),
            replaces: null,
          };
        const live = await one(
          client,
          `owner_service_id=$1 AND action_key=$2 AND state IN ('waiting','sending','submitted')`,
          [ownerServiceId, described.actionKey],
        );
        if (live?.executor !== 'oracle') return { known: null, replaces: null };
        // Asking again for what is live changes nothing, unless something else already waits to replace it.
        // Then this request is the newest one and has to stand in that line too.
        const { rows: waiting } = await client.query<{ any: boolean }>(
          'SELECT cardinality(replacements)>0 AS any FROM order_v2_commands WHERE command_id=$1',
          [live.commandId],
        );
        if (live.digest === described.digest && !waiting[0]?.any)
          return { known: null, replaces: null };
        if (!reserved)
          await client.query(
            `UPDATE order_v2_commands SET replacements=array_append(replacements,$2), updated_at=NOW()
             WHERE command_id=$1`,
            [live.commandId, sourceOperationId],
          );
        return { known: null, replaces: live };
      });
    },

    /**
     * Records an instruction once. Newer facts replace an instruction that was never signed. They cannot
     * replace one that may already be on chain. An unsent Oracle instruction must be cancelled there first.
     * With `withdrawn` nothing is replaced and an unknown request is stored as already taken back.
     */
    submit(
      described: OrderCommandDescription,
      request: Operation & { chainTime: number; withdrawn?: boolean },
    ): Promise<OrderCommand> {
      const { ownerServiceId, chainTime, withdrawn = false } = request;
      return withOrder(described, async (client) => {
        const same = await findOperation(client, described, request);
        if (same) return same;
        await requireFunding(client, described, ownerServiceId);
        // It says nothing about an equal instruction that came under another id.
        if (withdrawn)
          return insert(client, described, request, chainTime, {
            reason: 'Taken back before it arrived',
          });
        if ((await findReplaced(client, described, request))?.overtaken)
          return insert(client, described, request, chainTime, OVERTAKEN);

        const { instruction } = described;
        const current = await one(
          client,
          `owner_service_id=$1 AND action_key=$2 AND (state IN ('waiting','sending','submitted')
            OR (state='finalized' AND action<>'approve_enrollment'))`,
          [ownerServiceId, described.actionKey],
        );
        if (current?.digest === described.digest) {
          await insert(client, described, request, chainTime, {
            reason: 'Another request had already asked for the same instruction',
            aliasOf: current.commandId,
          });
          return current;
        }
        let receivedAt = chainTime;
        if (current) {
          if (current.state !== 'waiting' || current.executor === 'oracle')
            throw conflict('A different instruction for this action was already sent');
          await client.query(
            `UPDATE order_v2_commands SET state='withdrawn', updated_at=NOW(),
             reason='Replaced by a newer instruction before it was signed' WHERE command_id=$1`,
            [current.commandId],
          );
          // A company that signs again keeps the time of its first report.
          if (described.action === 'protect_dispute')
            receivedAt = Math.min(receivedAt, current.receivedAtChainTime);
        }
        // The same report can come again after its earlier request was taken back.
        if ('evidence' in instruction.action && described.action === 'protect_dispute') {
          const { rows: earlier } = await client.query<{ first: string | null }>(
            `SELECT min(received_at_chain_time) AS first FROM order_v2_commands
             WHERE owner_service_id=$1 AND action_key=$2 AND instruction->'action'->>'evidence'=$3`,
            [ownerServiceId, described.actionKey, instruction.action.evidence],
          );
          if (earlier[0]?.first) receivedAt = Math.min(receivedAt, Number(earlier[0].first));
        }
        return insert(client, described, request, receivedAt);
      });
    },
  };
}
