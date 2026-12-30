import type { PoolClient } from 'pg';
import { pool } from './connection';
import type { Trigger } from '../types/trigger';
import type { OracleDispatchFinality } from '../blockchain/dispatch-finality';

/** A dispatch that may still use the nonce of its signer. A V2 row that ended without a hash never can. */
const unresolved = (row: string) => `${row}.dispatch_started_at IS NOT NULL
 AND ${row}.dispatch_finality_evidence IS NULL AND ${row}.displaced_by IS NULL
 AND (${row}.order_action IS NOT NULL AND ${row}.tx_hash IS NULL AND ${row}.status='TERMINAL_FAILURE') IS NOT TRUE`;
/** Longer than any signer answer, so an attempt that is still signing is normally left alone. */
export const ABANDONED_SIGNING_SECONDS = 120;

export async function getUnresolvedSignerDispatch(signerScope: string): Promise<Trigger | null> {
  const result = await pool.query(
    `SELECT t.* FROM oracle_triggers t WHERE ${unresolved('t')}
     AND (dispatch_signer_scope=$1 OR dispatch_signer_scope IS NULL)
     ORDER BY dispatch_started_at,id LIMIT 1`,
    [signerScope],
  );
  return result.rows[0] ?? null;
}

/** Runs `work` in one transaction that excludes every other decision about the signer of this dispatch. */
export async function withSignerOf<T>(
  idempotencyKey: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT pg_advisory_xact_lock(91309,hashtext(dispatch_signer_scope)) FROM oracle_triggers
       WHERE idempotency_key=$1`,
      [idempotencyKey],
    );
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

/**
 * Ends a V2 dispatch that stopped before its signed bytes were stored. V2 stores them before any broadcast,
 * so such a dispatch never reached a node. A signer that answers later can no longer store its result. The
 * payment whose nonce it wanted is in the way again, so the next dispatch must take that nonce too.
 */
export async function endUnsignedOrderDispatch(
  idempotencyKey: string,
  olderThanSeconds: number,
): Promise<boolean> {
  return withSignerOf(idempotencyKey, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE oracle_triggers SET status='TERMINAL_FAILURE',updated_at=NOW(),
         last_error='The signing stopped before anything was sent, so it never ran'
       WHERE idempotency_key=$1 AND order_action IS NOT NULL AND tx_hash IS NULL
         AND status<>'TERMINAL_FAILURE' AND dispatch_started_at <= NOW() - make_interval(secs => $2)`,
      [idempotencyKey, olderThanSeconds],
    );
    if (rowCount === 1)
      await client.query(
        `UPDATE oracle_triggers SET displaced_by=NULL,updated_at=NOW()
         WHERE displaced_by=$1 AND dispatch_finality_evidence IS NULL AND status<>'TERMINAL_FAILURE'`,
        [idempotencyKey],
      );
    return rowCount === 1;
  });
}

/** Reserve the signer before any send. A different action cannot bypass unknown nonce exposure. */
export async function claimTriggerDispatch(
  idempotencyKey: string,
  signerScope: string,
  /** A lost V2 payment whose nonce this dispatch takes. */
  displacedKey: string | null = null,
): Promise<boolean> {
  if (!/^[1-9][0-9]*:0x[0-9a-f]{40}$/.test(signerScope))
    throw new Error('Invalid Oracle signer scope');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(91309,hashtext($1))', [signerScope]);
    if (displacedKey)
      await client.query(
        `UPDATE oracle_triggers SET displaced_by=$2,updated_at=NOW()
         WHERE idempotency_key=$1 AND displaced_by IS NULL AND dispatch_finality_evidence IS NULL`,
        [displacedKey, idempotencyKey],
      );
    const result = await client.query(
      `UPDATE oracle_triggers SET dispatch_started_at=NOW(),dispatch_signer_scope=$2,status='EXECUTING',updated_at=NOW()
       WHERE idempotency_key=$1 AND dispatch_started_at IS NULL AND funded_binding IS NOT NULL
       AND funded_binding->>'chainId'=split_part($2,':',1)
       AND status IN ('PENDING','EXECUTING','FAILED','PENDING_APPROVAL')
       AND NOT EXISTS (SELECT 1 FROM oracle_triggers other WHERE ${unresolved('other')}
         AND (other.dispatch_signer_scope=$2 OR other.dispatch_signer_scope IS NULL))
       RETURNING id`,
      [idempotencyKey, signerScope],
    );
    // A refused claim must not leave the other dispatch marked as displaced.
    await client.query(result.rowCount === 1 ? 'COMMIT' : 'ROLLBACK');
    return result.rowCount === 1;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
export async function resolveSignerDispatch(
  idempotencyKey: string,
  evidence: OracleDispatchFinality,
): Promise<void> {
  const verifiedAt = Date.parse(evidence.verifiedAt);
  if (
    evidence.policy !== 'oracle_dispatch_nonce_finality_v1' ||
    !Number.isFinite(verifiedAt) ||
    verifiedAt > Date.now() ||
    Date.now() - verifiedAt > 10000 ||
    !Number.isSafeInteger(evidence.blockNumber) ||
    evidence.blockNumber < 0 ||
    !/^0x[0-9a-f]{64}$/.test(evidence.blockHash) ||
    !/^0x[0-9a-f]{64}$/.test(evidence.transactionHash) ||
    (evidence.receiptStatus !== 0 && evidence.receiptStatus !== 1) ||
    evidence.witnessIds.length !== 2 ||
    evidence.witnessIds.some((id) => !/^[0-9a-f]{64}$/.test(id)) ||
    evidence.witnessIds[0] === evidence.witnessIds[1]
  )
    throw new Error('Fresh independent original dispatch evidence is required');
  const result = await pool.query(
    `UPDATE oracle_triggers SET dispatch_finality_evidence=$3::jsonb,updated_at=NOW()
     WHERE idempotency_key=$1 AND dispatch_signer_scope=$2 AND tx_hash=$4
       AND dispatch_started_at IS NOT NULL AND dispatch_finality_evidence IS NULL
     RETURNING id`,
    [idempotencyKey, evidence.signerScope, JSON.stringify(evidence), evidence.transactionHash],
  );
  if (result.rowCount === 1) return;
  const existing = await pool.query(
    'SELECT dispatch_finality_evidence FROM oracle_triggers WHERE idempotency_key=$1 AND dispatch_signer_scope=$2 AND tx_hash=$3',
    [idempotencyKey, evidence.signerScope, evidence.transactionHash],
  );
  const retained = existing.rows[0]?.dispatch_finality_evidence as
    OracleDispatchFinality | undefined;
  if (
    !retained ||
    retained.policy !== evidence.policy ||
    retained.signerScope !== evidence.signerScope ||
    retained.transactionHash !== evidence.transactionHash ||
    retained.blockNumber !== evidence.blockNumber ||
    retained.blockHash !== evidence.blockHash ||
    retained.receiptStatus !== evidence.receiptStatus
  )
    throw new Error('Original Oracle dispatch evidence changed');
}

/**
 * One nonce admits one transaction. Once this one is final, no other V2 dispatch with its nonce can run. There
 * can be several, because each later dispatch may have taken the nonce of the one before it.
 */
export async function endDispatchesWithSameNonce(idempotencyKey: string): Promise<void> {
  await withSignerOf(idempotencyKey, (client) =>
    client.query(
      `UPDATE oracle_triggers other SET status='TERMINAL_FAILURE', displaced_by=mine.idempotency_key,
       last_error='Another transaction used this nonce, so it never ran', updated_at=NOW()
     FROM oracle_triggers mine
     WHERE mine.idempotency_key=$1 AND mine.dispatch_finality_evidence IS NOT NULL
       AND other.idempotency_key<>mine.idempotency_key
       AND other.dispatch_signer_scope=mine.dispatch_signer_scope
       AND other.dispatch_nonce=mine.dispatch_nonce
       AND other.dispatch_finality_evidence IS NULL AND other.status<>'TERMINAL_FAILURE'`,
      [idempotencyKey],
    ),
  );
}
