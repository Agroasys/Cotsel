/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { GatewayError } from '../errors';
import type { GaslessCreateTradeExecutionInput } from './gaslessExecutionTypes';
import type { SettlementHandoffRecord } from './settlementStoreTypes';
import { assertHandoffMatchesExecution } from './gaslessExecutionValidation';
import { priorExecution, readCreateTradeNeverSigned } from './createTradeSigningHistory';
import type {
  CommandEvent,
  CreateTradeCommandClaim,
  CreateTradeCommandDraft,
  CreateTradeCommandObservation,
  CreateTradeRedriveRequest,
  PreSigningFailure,
} from './createTradeCommandTypes';

export type {
  CreateTradeCommandClaim,
  CreateTradeCommandDraft,
  CreateTradeCommandObservation,
  CreateTradeRedriveRequest,
  PreSigningFailure,
} from './createTradeCommandTypes';

const SIGNING_CLAIM_LOCK = 'gasless-create-trade:signing-claim';

export const CREATE_TRADE_MAXIMUM_PENDING = 100;
/** Change this name when the rule changes, so verdicts reached under an older rule are not reused. */
const TERMS_VERDICT = 'version_one_terms_v1';
// The accepted event is append-only and the command payload is immutable, so together they prove which
// terms were checked.
const TERMS_VERIFIED = `EXISTS (
  SELECT 1 FROM gasless_create_trade_attempts e
  WHERE e.command_id = c.command_id AND e.event_type = 'accepted' AND e.reason = '${TERMS_VERDICT}'
    AND e.evidence_reference = lower(c.request_payload->>'ricardianHash')
)`;
const COLUMNS = `c.command_id AS "commandId", c.handoff_id AS "handoffId", c.application_request_id AS "requestId", c.state,
  c.generation::text, c.attempt_count AS attempts, c.transaction_hash AS "transactionHash",
  o.outcome_status AS "outcomeStatus", o.transaction_hash AS "currentOutcomeHash",
  o.failure_code AS "currentOutcomeFailure", c.failure_code AS "failureCode", c.updated_at AS "updatedAt"`;
const UNTRACKED_COMMAND = "state='unknown' AND transaction_hash IS NULL";
const SIGNER_BLOCKED = `EXISTS (
  SELECT 1 FROM gasless_create_trade_commands
  WHERE state IN ('signing', 'unknown') AND transaction_hash IS NULL
)`;
const COMMAND_OUTCOME = `o.application_request_id=c.application_request_id AND o.resource_id=c.handoff_id
  AND o.resource_type='settlement_handoff' AND o.operation='create_trade'`;
const PRIOR_EXECUTION = priorExecution('c.handoff_id');

const REDRIVE_ELIGIBLE = `c.state='dead_letter' AND c.transaction_hash IS NULL AND c.signing_started_at IS NULL
  AND NOT (${PRIOR_EXECUTION}) AND NOT EXISTS (
    SELECT 1 FROM gasless_create_trade_attempts e WHERE e.command_id=c.command_id AND e.event_type='redriven'
  )`;
export { createTradeCommandDraft } from './createTradeCommandIdentity';

function deny(reason: string): never {
  throw new GatewayError(409, 'CONFLICT', 'Durable create-trade command cannot advance', {
    reason,
  });
}

async function recordAttempt(
  client: PoolClient,
  commandId: string,
  event: CommandEvent,
  generation: string,
  reason?: string,
  evidenceReference?: string,
): Promise<void> {
  await client.query(
    `INSERT INTO gasless_create_trade_attempts(command_id,event_type,generation,reason,evidence_reference)
     VALUES($1,$2,$3,$4,$5)`,
    [commandId, event, generation, reason ?? null, evidenceReference ?? null],
  );
}

async function assertAdmission(client: PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('gasless-create-trade-capacity'))");
  const result = await client.query<{ count: string; blocked: boolean }>(
    `SELECT (
      SELECT count(*)::text FROM gasless_create_trade_commands
      WHERE state IN ('pending', 'leased', 'signing', 'unknown')
    ) AS count, EXISTS (
      SELECT 1 FROM gasless_create_trade_commands WHERE ${UNTRACKED_COMMAND}
    ) AS blocked`,
  );
  const { count, blocked } = result.rows[0];
  if (blocked || Number(count) >= CREATE_TRADE_MAXIMUM_PENDING) {
    throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Durable create-trade intake is blocked', {
      reason: blocked ? 'unresolved_signing_work' : 'durable_queue_capacity',
    });
  }
}

export async function enqueueCreateTradeCommand(
  client: PoolClient,
  draft: CreateTradeCommandDraft,
  handoff: SettlementHandoffRecord,
): Promise<string> {
  assertHandoffMatchesExecution(handoff, draft.input, draft.tokenAddress);
  const existing = await client.query<{ fingerprint: string; owner: string; requestId: string }>(
    `SELECT request_fingerprint AS fingerprint, owner_service_id AS owner,
       application_request_id AS "requestId"
     FROM gasless_create_trade_commands WHERE handoff_id=$1`,
    [draft.input.handoffId],
  );
  const row = existing.rows[0];
  if (row) {
    if (row.fingerprint !== draft.fingerprint || row.owner !== draft.input.sourceApiKeyId) {
      deny('command_payload_conflict');
    }
    return row.requestId;
  }
  if (handoff.executionStatus !== 'pending') deny('command_handoff_already_started');
  await assertAdmission(client);
  await client.query(
    `INSERT INTO gasless_create_trade_commands
      (command_id,handoff_id,owner_service_id,request_fingerprint,request_payload,application_request_id)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [
      draft.commandId,
      draft.input.handoffId,
      draft.input.sourceApiKeyId,
      draft.fingerprint,
      draft.input,
      draft.input.requestId,
    ],
  );
  await recordAttempt(
    client,
    draft.commandId,
    'accepted',
    '0',
    ...(draft.termsVerified ? [TERMS_VERDICT, draft.input.ricardianHash.toLowerCase()] : []),
  );
  return draft.input.requestId;
}

export function createPostgresCreateTradeCommandStore(
  pool: Pool,
  options: { leaseSeconds?: number; maximumAttempts?: number } = {},
) {
  const leaseSeconds = options.leaseSeconds ?? 60;
  const maximumAttempts = options.maximumAttempts ?? 3;
  if (
    !Number.isInteger(leaseSeconds) ||
    leaseSeconds < 1 ||
    leaseSeconds > 600 ||
    !Number.isInteger(maximumAttempts) ||
    maximumAttempts < 1 ||
    maximumAttempts > 20
  )
    throw new Error('Bounded command lease and attempts are required');

  async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');
      await client.query("SET LOCAL lock_timeout = '3s'");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async function finishSigning(
    claim: CreateTradeCommandClaim,
    state: 'completed' | 'unknown',
    transactionHash: string | null = null,
  ): Promise<void> {
    await transaction(async (client) => {
      const result = await client.query(
        `UPDATE gasless_create_trade_commands c
         SET state=$4,
           transaction_hash=(
             SELECT o.transaction_hash FROM gasless_transaction_outcomes o WHERE ${COMMAND_OUTCOME}
               AND ($5::text IS NULL OR o.transaction_hash=$5)
           ),
           failure_code=CASE WHEN $4='unknown' THEN 'signing_outcome_unknown' ELSE NULL END,
           updated_at=clock_timestamp()
         WHERE command_id=$1 AND lease_token=$2 AND generation=$3 AND state='signing'
           AND lease_expires_at>clock_timestamp()
           AND ($4='unknown' OR EXISTS (
             SELECT 1 FROM gasless_transaction_outcomes o
             WHERE ${COMMAND_OUTCOME} AND o.transaction_hash=$5
           ))`,
        [claim.commandId, claim.token, claim.generation, state, transactionHash],
      );
      if (result.rowCount !== 1) deny('command_signing_owner_changed');
      await recordAttempt(client, claim.commandId, state, claim.generation);
    });
  }

  return {
    leaseHeartbeatIntervalMs: Math.max(100, Math.floor((leaseSeconds * 1000) / 3)),
    async inspect(commandId: string): Promise<CreateTradeCommandObservation | null> {
      return (
        (
          await pool.query<CreateTradeCommandObservation>(
            `SELECT ${COLUMNS}, (${REDRIVE_ELIGIBLE}) AS "redriveEligible" FROM gasless_create_trade_commands c
             LEFT JOIN gasless_transaction_outcomes o ON ${COMMAND_OUTCOME}
             WHERE c.command_id=$1`,
            [commandId],
          )
        ).rows[0] ?? null
      );
    },

    async match(draft: CreateTradeCommandDraft): Promise<CreateTradeCommandObservation | null> {
      const result = await pool.query<
        CreateTradeCommandObservation & { fingerprint: string; owner: string }
      >(
        `SELECT ${COLUMNS}, c.request_fingerprint AS fingerprint, c.owner_service_id AS owner
         FROM gasless_create_trade_commands c
         LEFT JOIN gasless_transaction_outcomes o ON ${COMMAND_OUTCOME}
         WHERE c.handoff_id=$1`,
        [draft.input.handoffId],
      );
      const row = result.rows[0];
      if (!row) return null;
      if (row.fingerprint !== draft.fingerprint || row.owner !== draft.input.sourceApiKeyId) {
        deny('command_payload_conflict');
      }
      const { fingerprint: _fingerprint, owner: _owner, ...observation } = row;
      return observation;
    },

    neverSigned: (handoffId: string, owner: string) =>
      readCreateTradeNeverSigned(pool, handoffId, owner),

    async queueStatus() {
      const result = await pool.query<{
        pending: number;
        oldest: Date | null;
        untracked: boolean;
        deadLetter: boolean;
        ambiguous: number;
        signing: number;
        oldestAmbiguous: Date | null;
      }>(`SELECT count(*) FILTER (WHERE state IN ('pending','leased'))::int AS pending,
          min(created_at) FILTER (WHERE state IN ('pending','leased')) AS oldest,
          COALESCE(bool_or(${UNTRACKED_COMMAND}), false) AS untracked,
          COALESCE(bool_or(state='dead_letter'), false) AS "deadLetter",
          count(*) FILTER (WHERE state IN ('signing','unknown'))::int AS ambiguous,
          count(*) FILTER (WHERE state='signing')::int AS signing,
          min(updated_at) FILTER (WHERE state IN ('signing','unknown')) AS "oldestAmbiguous"
        FROM gasless_create_trade_commands WHERE state IN ('pending','leased','signing','unknown','dead_letter')`);
      return result.rows[0];
    },

    async claim(): Promise<CreateTradeCommandClaim | null> {
      return transaction(async (client) => {
        const result = await client.query<CreateTradeCommandClaim>(
          `WITH candidate AS (
             SELECT command_id FROM gasless_create_trade_commands
             WHERE (state='pending' OR (state='leased' AND lease_expires_at<=clock_timestamp()))
               AND available_at<=clock_timestamp() AND attempt_count<$1 AND NOT ${SIGNER_BLOCKED}
             ORDER BY available_at,created_at,command_id FOR UPDATE SKIP LOCKED LIMIT 1
           )
           UPDATE gasless_create_trade_commands c
           SET state='leased', lease_token=$2, lease_expires_at=clock_timestamp()+($3*interval '1 second'),
             generation=generation+1, attempt_count=attempt_count+1, updated_at=clock_timestamp()
           FROM candidate WHERE c.command_id=candidate.command_id
           RETURNING c.command_id AS "commandId", c.lease_token AS token, c.generation::text,
             c.request_payload AS input, ${TERMS_VERIFIED} AS "termsVerified"`,
          [maximumAttempts, randomUUID(), leaseSeconds],
        );
        const row = result.rows[0];
        if (!row) return null;
        await recordAttempt(client, row.commandId, 'claimed', row.generation);
        return row;
      });
    },

    async beginSigning(claim: CreateTradeCommandClaim): Promise<void> {
      await transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [SIGNING_CLAIM_LOCK]);
        const result = await client.query(
          `UPDATE gasless_create_trade_commands c
           SET state='signing', signing_started_at=clock_timestamp(), updated_at=clock_timestamp(),
             lease_expires_at=clock_timestamp()+($4*interval '1 second')
           WHERE command_id=$1 AND lease_token=$2 AND generation=$3 AND state='leased'
             AND lease_expires_at>clock_timestamp() AND NOT ${SIGNER_BLOCKED} AND NOT (${PRIOR_EXECUTION})
             AND EXISTS (SELECT 1 FROM settlement_handoffs h WHERE h.handoff_id=c.handoff_id
               AND h.execution_status IN ('accepted','queued'))`,
          [claim.commandId, claim.token, claim.generation, leaseSeconds],
        );
        if (result.rowCount !== 1) deny('command_signing_fence_unavailable');
        await recordAttempt(client, claim.commandId, 'signing', claim.generation);
      });
    },

    async renewSigning(claim: CreateTradeCommandClaim): Promise<boolean> {
      return transaction(async (client) => {
        const result = await client.query(
          `UPDATE gasless_create_trade_commands SET lease_expires_at=clock_timestamp()+($4*interval '1 second')
           WHERE command_id=$1 AND lease_token=$2 AND generation=$3 AND state='signing'
             AND lease_expires_at>clock_timestamp()`,
          [claim.commandId, claim.token, claim.generation, leaseSeconds],
        );
        return result.rowCount === 1;
      });
    },

    complete: (claim: CreateTradeCommandClaim, transactionHash: string) =>
      finishSigning(claim, 'completed', transactionHash),
    unknown: (claim: CreateTradeCommandClaim, transactionHash?: string) =>
      finishSigning(claim, 'unknown', transactionHash),

    async preSigningFailure(
      claim: CreateTradeCommandClaim,
      reason: PreSigningFailure,
      state: 'leased' | 'signing' = 'leased',
    ): Promise<void> {
      await transaction(async (client) => {
        const result = await client.query<{ state: 'pending' | 'dead_letter' }>(
          `UPDATE gasless_create_trade_commands c
           SET state=CASE WHEN $4='pre_signing_validation' OR (attempt_count >= $5 AND $4<>'terms_unavailable')
                 THEN 'dead_letter' ELSE 'pending' END,
             attempt_count=attempt_count-CASE WHEN $4='terms_unavailable' THEN 1 ELSE 0 END,
             lease_token=NULL, lease_expires_at=NULL, signing_started_at=NULL, failure_code=$4,
             available_at=clock_timestamp()+CASE WHEN $4='terms_unavailable'
               THEN interval '30 seconds' ELSE attempt_count*interval '5 seconds' END,
             updated_at=clock_timestamp()
           WHERE command_id=$1 AND lease_token=$2 AND generation=$3 AND state=$6
             AND lease_expires_at>clock_timestamp()
             AND (state='leased' OR (transaction_hash IS NULL AND NOT (${PRIOR_EXECUTION})))
           RETURNING state`,
          [claim.commandId, claim.token, claim.generation, reason, maximumAttempts, state],
        );
        if (!result.rows[0]) deny('command_lease_changed');
        const event = result.rows[0].state === 'pending' ? 'retry_scheduled' : 'dead_letter';
        await recordAttempt(
          client,
          claim.commandId,
          event,
          claim.generation,
          state === 'signing' ? 'signer_not_invoked' : reason,
        );
      });
    },

    async recover(): Promise<void> {
      await transaction(async (client) => {
        const expired = await client.query<{ commandId: string; generation: string }>(
          `WITH expired AS (
             SELECT command_id FROM gasless_create_trade_commands
             WHERE state='leased' AND lease_expires_at<=clock_timestamp() AND attempt_count >= $1
             ORDER BY lease_expires_at FOR UPDATE SKIP LOCKED LIMIT 100
           )
           UPDATE gasless_create_trade_commands c
           SET state='dead_letter', lease_token=NULL, lease_expires_at=NULL,
             failure_code='lease_attempts_exhausted', updated_at=clock_timestamp()
           FROM expired WHERE c.command_id=expired.command_id
           RETURNING c.command_id AS "commandId", c.generation::text`,
          [maximumAttempts],
        );
        for (const row of expired.rows) {
          await recordAttempt(
            client,
            row.commandId,
            'dead_letter',
            row.generation,
            'lease_attempts_exhausted',
          );
        }

        const ownership = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
          [SIGNING_CLAIM_LOCK],
        );
        if (!ownership.rows[0].locked) return;

        // Only expired signing leases become observation-only. No signer/RPC call holds a DB lock.
        const recovery = await client.query<{
          commandId: string;
          generation: string;
          state: 'observed' | 'unknown';
          failure: string | null;
        }>(
          `WITH candidates AS (
             SELECT c.command_id, o.transaction_hash, o.outcome_status
             FROM gasless_create_trade_commands c
             LEFT JOIN gasless_transaction_outcomes o ON ${COMMAND_OUTCOME}
             WHERE (c.state='signing' AND c.lease_expires_at<=clock_timestamp())
               OR (c.state='unknown' AND o.transaction_hash IS NOT NULL
               AND (c.transaction_hash IS DISTINCT FROM o.transaction_hash
                 OR c.outcome_status IS DISTINCT FROM o.outcome_status))
             ORDER BY c.updated_at FOR UPDATE OF c SKIP LOCKED LIMIT 100
           )
           UPDATE gasless_create_trade_commands c
           SET state=CASE WHEN o.outcome_status IN ('confirmed','reverted','replaced')
                 THEN 'observed' ELSE 'unknown' END,
             transaction_hash=COALESCE(o.transaction_hash,c.transaction_hash),
             outcome_status=o.outcome_status,
             failure_code=CASE WHEN o.outcome_status IN ('confirmed','reverted','replaced')
                 THEN NULL ELSE 'signing_outcome_unknown' END,
             updated_at=clock_timestamp()
           FROM candidates o WHERE c.command_id=o.command_id
           RETURNING c.command_id AS "commandId", c.generation::text, c.state, c.failure_code AS failure`,
        );
        for (const row of recovery.rows) {
          await recordAttempt(
            client,
            row.commandId,
            row.state,
            row.generation,
            row.failure ?? undefined,
          );
        }
      });
    },

    async redrive(
      input: CreateTradeRedriveRequest,
      verify: (input: GaslessCreateTradeExecutionInput, termsVerified: boolean) => Promise<void>,
    ): Promise<void> {
      if (
        !/^[a-z0-9_-]{1,64}$/i.test(input.reason) ||
        !/^[a-z0-9_./:-]{1,128}$/i.test(input.evidenceReference) ||
        !input.actor ||
        input.actor.length > 128
      ) {
        throw new GatewayError(400, 'VALIDATION_ERROR', 'Redrive audit evidence is invalid');
      }
      // Verification is read-only and runs outside a transaction. The final update rechecks all fences.
      const candidate = await pool.query<{
        input: GaslessCreateTradeExecutionInput;
        termsVerified: boolean;
      }>(
        `SELECT request_payload AS input, ${TERMS_VERIFIED} AS "termsVerified" FROM gasless_create_trade_commands c
         WHERE command_id=$1 AND generation=$2 AND ${REDRIVE_ELIGIBLE}`,
        [input.commandId, input.generation],
      );
      if (!candidate.rows[0]) deny('command_redrive_precondition');
      await verify(candidate.rows[0].input, candidate.rows[0].termsVerified);
      await transaction(async (client) => {
        await assertAdmission(client);
        const result = await client.query(
          `UPDATE gasless_create_trade_commands c
           SET state='pending', generation=generation+1, attempt_count=0, failure_code=NULL,
             available_at=clock_timestamp(), updated_at=clock_timestamp()
           WHERE command_id=$1 AND generation=$2 AND ${REDRIVE_ELIGIBLE}
           RETURNING generation::text`,
          [input.commandId, input.generation],
        );
        if (!result.rows[0]) deny('command_redrive_precondition');
        await client.query(
          `INSERT INTO gasless_create_trade_attempts
            (command_id,event_type,generation,actor,reason,evidence_reference)
           VALUES($1,'redriven',$2,$3,$4,$5)`,
          [
            input.commandId,
            result.rows[0].generation,
            input.actor,
            input.reason,
            input.evidenceReference,
          ],
        );
      });
    },
  };
}

export type CreateTradeCommandStore = ReturnType<typeof createPostgresCreateTradeCommandStore>;
