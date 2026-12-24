/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { GatewayError } from '../../errors';
import type {
  OrderCommandDescription,
  OrderCommandEffect,
  OrderCommandEvidence,
  OrderCommandState,
} from './orderCommand';
import {
  ORDER_COMMAND_COLUMNS,
  readOrderCommand,
  type OrderCommand,
  type OrderCommandRow,
} from './orderCommandRow';
import { HELD_ON_CHAIN, OPEN_PROTECTION, openProtection, REVIEWED } from './orderProtection';

const FUNDED_BY = `SELECT 1 FROM order_v2_commands WHERE chain_id=$1 AND escrow_address=$2 AND order_key=$3
 AND owner_service_id=$4 AND action='fund_order' AND state='finalized'
 AND evidence->'binding'->>'agreementDigest'=$5 LIMIT 1`;

export interface NonceHolder {
  holder: 'v1' | OrderCommandEffect;
  commandId: string | null;
  /**
   * A payment that may not be sent again, one that lost its nonce to another transaction, or an attempt
   * that stopped before it was signed. Only a caller that holds both relayer locks can conclude the last.
   */
  givesWay: boolean;
}

const conflict = (message: string) => new GatewayError(409, 'CONFLICT', message);
const LIVE: readonly OrderCommandState[] = ['waiting', 'sending', 'submitted'];

type OrderScope = Pick<OrderCommand, 'chainId' | 'escrowAddress' | 'orderKey'>;
const scope = (order: OrderScope) => [order.chainId, order.escrowAddress, order.orderKey];

export function createOrderCommandStore(pool: Pool) {
  /** Serializes everything that decides about one order. No chain or service call happens inside it. */
  async function withOrder<T>(
    order: OrderScope,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `order-v2:${scope(order).join(':')}`,
      ]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function one(
    database: Pick<PoolClient, 'query'>,
    where: string,
    values: unknown[],
  ): Promise<OrderCommand | null> {
    const { rows } = await database.query<OrderCommandRow>(
      `SELECT ${ORDER_COMMAND_COLUMNS} FROM order_v2_commands WHERE ${where} ORDER BY created_at DESC LIMIT 1`,
      values,
    );
    return rows[0] ? readOrderCommand(rows[0]) : null;
  }

  /** Changes a row only from the exact attempt the caller saw. Returns the current row either way. */
  async function change(
    command: OrderCommand,
    from: OrderCommandState,
    assignments: string,
    values: unknown[] = [],
  ): Promise<OrderCommand> {
    await pool.query(
      `UPDATE order_v2_commands SET ${assignments}, updated_at=NOW()
       WHERE command_id=$1 AND state=$2 AND attempt_token IS NOT DISTINCT FROM $3::uuid`,
      [command.commandId, from, command.attemptToken, ...values],
    );
    return (await one(pool, 'command_id=$1', [command.commandId]))!;
  }

  return {
    get: (commandId: string, ownerServiceId: string) =>
      one(pool, 'command_id=$1 AND owner_service_id=$2', [commandId, ownerServiceId]),

    live: (ownerServiceId: string, actionKey: string) =>
      one(
        pool,
        `owner_service_id=$1 AND action_key=$2 AND state IN ('waiting','sending','submitted')`,
        [ownerServiceId, actionKey],
      ),

    byId: (commandId: string) => one(pool, 'command_id=$1', [commandId]),

    byOperation: (ownerServiceId: string, sourceOperationId: string) =>
      one(pool, 'owner_service_id=$1 AND source_operation_id=$2', [
        ownerServiceId,
        sourceOperationId,
      ]),

    /**
     * Holds that this service placed and that have no more reason: the late dispute ended without reaching
     * the contract, or the payment that nobody wanted used up its nonce.
     */
    async leftoverHolds(order: OrderScope): Promise<OrderCommand[]> {
      const { rows } = await pool.query<OrderCommandRow>(
        `SELECT ${ORDER_COMMAND_COLUMNS} FROM order_v2_commands p
         WHERE p.chain_id=$1 AND p.escrow_address=$2 AND p.order_key=$3 AND p.action='hold_correction'
         AND p.state IN ('waiting','sending','submitted','finalized') AND NOT ${REVIEWED}
         AND EXISTS (SELECT 1 FROM order_v2_commands d
          WHERE p.source_operation_id LIKE d.command_id::text || ':hold:%'
          AND ((d.action='protect_dispute' AND d.state IN ('refused','withdrawn'))
           OR (d.effect='payout' AND d.state NOT IN ('sending','submitted'))))
         ORDER BY p.created_at`,
        scope(order),
      );
      return rows.map(readOrderCommand);
    },

    /** The finalized funding decides which service an order belongs to. A caller's claim does not. */
    async ownsOrder(
      ownerServiceId: string,
      order: OrderScope,
      agreementDigest: string,
    ): Promise<boolean> {
      const { rowCount } = await pool.query(FUNDED_BY, [
        ...scope(order),
        ownerServiceId,
        agreementDigest,
      ]);
      return rowCount === 1;
    },

    /** How many holds of this instruction already ended, so that the next one gets a new id. */
    async endedHolds(commandId: string): Promise<number> {
      const { rows } = await pool.query<{ ended: number }>(
        `SELECT count(*)::int AS ended FROM order_v2_commands p
         WHERE p.source_operation_id LIKE $1 || ':hold:%'
         AND (p.state IN ('refused','withdrawn') OR ${REVIEWED})`,
        [commandId],
      );
      return rows[0].ended;
    },

    /** A hold that is on its way or on chain, and not reviewed. */
    async openHold(order: OrderScope): Promise<OrderCommand | null> {
      const { rows } = await pool.query<OrderCommandRow>(
        `SELECT ${ORDER_COMMAND_COLUMNS} FROM order_v2_commands p
         WHERE p.chain_id=$1 AND p.escrow_address=$2 AND p.order_key=$3 AND p.action='hold_correction'
         AND p.state IN ('waiting','sending','submitted','finalized') AND NOT ${REVIEWED}
         ORDER BY p.created_at LIMIT 1`,
        scope(order),
      );
      return rows[0] ? readOrderCommand(rows[0]) : null;
    },

    async isHeldOnChain(order: OrderScope): Promise<boolean> {
      const { rowCount } = await pool.query(HELD_ON_CHAIN, scope(order));
      return rowCount === 1;
    },

    /** Payments of this order that may still reach the chain. */
    async unresolvedPayments(order: OrderScope): Promise<OrderCommand[]> {
      const { rows } = await pool.query<OrderCommandRow>(
        `SELECT ${ORDER_COMMAND_COLUMNS} FROM order_v2_commands WHERE chain_id=$1 AND escrow_address=$2 AND order_key=$3
         AND effect='payout' AND state IN ('sending','submitted') ORDER BY created_at`,
        scope(order),
      );
      return rows.map(readOrderCommand);
    },

    async isProtected(order: OrderScope): Promise<boolean> {
      return (await pool.query(OPEN_PROTECTION, scope(order))).rowCount === 1;
    },

    async finalizedClosure(order: OrderScope): Promise<OrderCommand | null> {
      return one(
        pool,
        `chain_id=$1 AND escrow_address=$2 AND order_key=$3 AND state='finalized'
         AND action IN ('release_accepted','release_expired','refund_unperformed')`,
        scope(order),
      );
    },

    /**
     * Records an instruction once. Newer facts replace an instruction that was never signed. They cannot
     * replace one that may already be on chain. An unsent Oracle instruction must be cancelled there first.
     * With `withdrawn` nothing is replaced and an unknown request is stored as already taken back.
     */
    submit(
      described: OrderCommandDescription,
      request: {
        ownerServiceId: string;
        sourceOperationId: string;
        chainTime: number;
        withdrawn?: boolean;
      },
    ): Promise<OrderCommand> {
      const { ownerServiceId, sourceOperationId, chainTime, withdrawn = false } = request;
      return withOrder(described, async (client) => {
        const same = await one(client, 'owner_service_id=$1 AND source_operation_id=$2', [
          ownerServiceId,
          sourceOperationId,
        ]);
        if (same) {
          if (same.digest !== described.digest)
            throw conflict('This operation id already belongs to a different instruction');
          return same;
        }
        const { instruction } = described;
        if (!('request' in instruction)) {
          const funded = await client.query(FUNDED_BY, [
            ...scope(described),
            ownerServiceId,
            instruction.binding.agreementDigest,
          ]);
          if (!funded.rowCount)
            throw conflict('This service has no finalized funding of this order');
        }

        const current = await one(
          client,
          `owner_service_id=$1 AND action_key=$2 AND (state IN ('waiting','sending','submitted')
            OR (state='finalized' AND action<>'approve_enrollment'))`,
          [ownerServiceId, described.actionKey],
        );
        let receivedAt = chainTime;
        if (current?.digest === described.digest) return current;
        if (current && !withdrawn) {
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
        const { rows } = await client.query<OrderCommandRow>(
          `INSERT INTO order_v2_commands (command_id,owner_service_id,source_operation_id,chain_id,
            escrow_address,order_key,action,action_key,executor,effect,instruction,instruction_digest,
            received_at_chain_time,state,reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING ${ORDER_COMMAND_COLUMNS}`,
          [
            randomUUID(),
            ownerServiceId,
            sourceOperationId,
            ...scope(described),
            described.action,
            described.actionKey,
            described.executor,
            described.effect,
            JSON.stringify(described.instruction),
            described.digest,
            receivedAt,
            withdrawn ? 'withdrawn' : 'waiting',
            withdrawn ? 'Taken back before it arrived' : null,
          ],
        );
        return readOrderCommand(rows[0]);
      });
    },

    /**
     * Takes the right to use a key for this instruction. A payment gets it only while no protection is
     * recorded and no other payment of the order is unresolved. A review waits for such a payment too,
     * because an old payment could run as soon as the review lifts the hold. Only one caller can get it.
     */
    claim(
      command: OrderCommand,
      signer: { address: string; nonce: number } | null,
    ): Promise<{ command: OrderCommand; claimed: boolean }> {
      return withOrder(command, async (client) => {
        let blocked: string | null = null;
        if (command.effect === 'payout' || command.action === 'resolve_correction') {
          const other = await client.query(
            `SELECT 1 FROM order_v2_commands WHERE chain_id=$1 AND escrow_address=$2 AND order_key=$3
             AND effect='payout' AND state IN ('sending','submitted') AND command_id<>$4`,
            [...scope(command), command.commandId],
          );
          if (
            command.effect === 'payout' &&
            (await client.query(OPEN_PROTECTION, scope(command))).rowCount
          )
            blocked = 'A dispute or correction is recorded for this order';
          else if (other.rowCount) blocked = 'Another payment of this order is unresolved';
        }
        if (command.effect === 'fund') {
          const other = await client.query(
            `SELECT 1 FROM order_v2_commands WHERE chain_id=$1 AND escrow_address=$2 AND order_key=$3
             AND effect='fund' AND state IN ('sending','submitted','finalized') AND command_id<>$4`,
            [...scope(command), command.commandId],
          );
          if (other.rowCount) blocked = 'Another funding of this order is unresolved or final';
        }
        const updated = await client.query(
          blocked
            ? `UPDATE order_v2_commands SET reason=$2, refusal=NULL, updated_at=NOW()
               WHERE command_id=$1 AND state='waiting'`
            : `UPDATE order_v2_commands SET state='sending', attempt_token=$2, sending_started_at=NOW(),
                signer_address=$3, transaction_nonce=$4, refusal=NULL, reason=NULL, updated_at=NOW()
               WHERE command_id=$1 AND state='waiting'`,
          blocked
            ? [command.commandId, blocked]
            : [
                command.commandId,
                randomUUID(),
                signer?.address.toLowerCase() ?? null,
                signer?.nonce ?? null,
              ],
        );
        const claimed = !blocked && updated.rowCount === 1;
        // Only one transaction can own a nonce. Without this, two lost ones would wait for each other.
        if (claimed && signer)
          await client.query(
            `UPDATE order_v2_commands SET gives_way=TRUE, updated_at=NOW()
             WHERE signer_address=$1 AND transaction_nonce=$2 AND state='submitted'`,
            [signer.address.toLowerCase(), signer.nonce],
          );
        return {
          command: (await one(client, 'command_id=$1', [command.commandId]))!,
          claimed,
        };
      });
    },

    /** Stores the hash before any broadcast. It fails if the attempt was taken back in the meantime. */
    async recordSubmitted(
      command: OrderCommand,
      hash: string,
      signedTransaction: string | null,
    ): Promise<OrderCommand> {
      const current = await change(
        command,
        'sending',
        `state='submitted', transaction_hash=$4, signed_transaction=$5, reason=NULL, refusal=NULL`,
        [hash.toLowerCase(), signedTransaction],
      );
      if (current.transactionHash !== hash.toLowerCase())
        throw conflict('This attempt is no longer the current one');
      return current;
    },

    /** The Oracle sent an earlier request although this service had already returned the command. */
    recordLateSubmission: (command: OrderCommand, hash: string): Promise<OrderCommand> =>
      change(
        command,
        'waiting',
        `state='submitted', attempt_token=$4::uuid, transaction_hash=$5, reason=NULL, refusal=NULL`,
        [randomUUID(), hash.toLowerCase()],
      ),

    /** Only for an attempt that certainly cannot reach the chain any more. */
    returnToWaiting: (
      command: OrderCommand,
      reason: string,
      refusal: string | null = null,
      attemptEnded = command.transactionHash !== null,
    ) =>
      change(
        command,
        command.state,
        `state='waiting', attempt_token=NULL, sending_started_at=NULL, signer_address=NULL,
         transaction_nonce=NULL, signed_transaction=NULL, gives_way=FALSE,
         earlier_hashes=CASE WHEN transaction_hash IS NULL THEN earlier_hashes
          ELSE array_append(earlier_hashes, transaction_hash) END,
         transaction_hash=NULL, reason=$4, refusal=$5, ended_attempts=ended_attempts+$6::int`,
        [reason, refusal, attemptEnded ? 1 : 0],
      ),

    /** Whether this attempt got as far as the managed signer. The reservation comes before the signature. */
    async reservedNonce(command: OrderCommand): Promise<boolean> {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM gasless_nonce_reservations WHERE resource_type='order_v2_command'
         AND resource_id=$1 AND chain_id=$2 AND transaction_nonce=$3`,
        [command.commandId, command.chainId, command.transactionNonce],
      );
      return rowCount === 1;
    },

    /** A relayed attempt without a hash was never broadcast, because the hash is stored first. */
    async returnAbandoned(command: OrderCommand, olderThanSeconds: number): Promise<OrderCommand> {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM order_v2_commands WHERE command_id=$1 AND state='sending' AND executor='relayer'
         AND attempt_token=$2 AND sending_started_at < NOW() - make_interval(secs => $3)`,
        [command.commandId, command.attemptToken, olderThanSeconds],
      );
      return rowCount
        ? this.returnToWaiting(command, 'The earlier attempt stopped before it was signed')
        : command;
    },

    note: (command: OrderCommand, reason: string, refusal: string | null = null) =>
      change(command, command.state, 'reason=$4, refusal=$5', [reason, refusal]),

    end: (
      command: OrderCommand,
      state: 'refused' | 'withdrawn',
      reason: string,
      refusal?: string,
    ) =>
      change(command, command.state, 'state=$4, reason=$5, refusal=$6, attempt_token=NULL', [
        state,
        reason,
        refusal ?? null,
      ]),

    settle: (
      command: OrderCommand,
      state: 'finalized' | 'reverted',
      evidence: OrderCommandEvidence,
    ) =>
      change(
        command,
        'submitted',
        `state=$4, evidence=$5, attempt_token=NULL, signed_transaction=NULL, gives_way=FALSE, reason=NULL,
         refusal=NULL`,
        [state, JSON.stringify(evidence)],
      ),

    /** Its service no longer wants this payment, so the next transaction may take its nonce. */
    giveUpNonce: (command: OrderCommand) => change(command, 'submitted', 'gives_way=TRUE'),

    /** Unresolved transactions of this signer at one nonce, across both protocol versions. */
    async nonceHolders(signerAddress: string, nonce: number): Promise<NonceHolder[]> {
      const { rows } = await pool.query<NonceHolder>(
        `SELECT effect AS holder, command_id AS "commandId",
          (state='sending' OR gives_way OR (effect='payout' AND EXISTS (${openProtection('c.chain_id', 'c.escrow_address', 'c.order_key')})))
           AS "givesWay"
          FROM order_v2_commands c
          WHERE signer_address=$1 AND transaction_nonce=$2 AND state IN ('sending','submitted')
         UNION ALL SELECT 'v1', NULL, FALSE FROM gasless_transaction_outcomes
          WHERE lower(signer_address)=$1 AND transaction_nonce=$2
          AND outcome_status IN ('broadcast_pending','broadcast_unknown','confirmation_pending')
         UNION ALL SELECT 'v1', NULL, reservation_status='reserved' FROM gasless_nonce_reservations
          WHERE signer_address=$1 AND transaction_nonce=$2 AND resource_type<>'order_v2_command'`,
        [signerAddress.toLowerCase(), nonce],
      );
      return rows;
    },
  };
}

export type OrderCommandStore = ReturnType<typeof createOrderCommandStore>;
export const isLive = (command: OrderCommand) => LIVE.includes(command.state);
