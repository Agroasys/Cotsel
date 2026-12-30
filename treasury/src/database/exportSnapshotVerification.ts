/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool, PoolClient } from 'pg';
import type { SettlementScope } from '../core/settlementScope';

/**
 * The tables that an export of this scope reads. Decisions about version 2 never restart an export of version 1, except
 * a finding about the authority that both versions share: the generation below names it.
 */
export function exportSourceTables(scope: SettlementScope): string[] {
  return [
    'treasury_ledger_entries',
    'payout_lifecycle_events',
    'bank_payout_confirmations',
    'treasury_ingestion_state',
    ...(scope === 'V2'
      ? ['treasury_order_v2_resolutions', 'treasury_order_v2_resolution_decisions']
      : []),
  ];
}

export async function readSourceGeneration(
  client: Pool | PoolClient,
  scope: SettlementScope,
): Promise<string> {
  const tables = exportSourceTables(scope);
  const guards = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname = ANY($1)
      AND t.tgname='treasury_export_source_generation' AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal`,
    [tables],
  );
  if (guards.rows[0]?.count !== String(tables.length))
    throw new Error('Export source guard unavailable');
  const result = await client.query<{ generation: string }>(
    `SELECT concat_ws(':',
    (SELECT last_value::text || '/' || is_called::text FROM treasury_export_ledger_generation),
    (SELECT last_value::text || '/' || is_called::text FROM treasury_export_payout_generation),
    (SELECT last_value::text || '/' || is_called::text FROM treasury_export_bank_generation),
    (SELECT last_value::text || '/' || is_called::text FROM treasury_export_ingestion_generation),
    (SELECT 'findings/' || string_agg(resolution_id::text, ',' ORDER BY resolution_id)
     FROM treasury_shared_authority_findings),
    CASE WHEN $1 = 'V2' THEN
      (SELECT last_value::text || '/' || is_called::text FROM treasury_export_resolution_generation) END) AS generation`,
    [scope],
  );
  return result.rows[0].generation;
}

/**
 * Compare captured rows without blocking financial writers. The publication
 * transaction must subsequently lock sources and check the generation fence.
 */
export async function capturedSourcesMatch(
  client: Pool | PoolClient,
  jobId: string,
  attempt: number,
  cutoff: Date,
  scope: SettlementScope,
): Promise<boolean> {
  const result = await client.query<{ mismatches: string }>(
    `WITH captured AS (
       SELECT * FROM treasury_export_rows WHERE job_id=$1 AND attempt=$2
     ), current_rows AS (
       SELECT e.id, to_jsonb(e) AS entry, to_jsonb(p) AS payout, to_jsonb(b) AS bank
       FROM treasury_ledger_entries e
       LEFT JOIN LATERAL (SELECT * FROM payout_lifecycle_events WHERE ledger_entry_id=e.id ORDER BY created_at DESC, id DESC LIMIT 1) p ON TRUE
       LEFT JOIN LATERAL (SELECT * FROM bank_payout_confirmations WHERE ledger_entry_id=e.id ORDER BY confirmed_at DESC, id DESC LIMIT 1) b ON TRUE
       WHERE e.created_at <= $3 AND (e.order_v2_fee_event_id IS NOT NULL) = ($4 = 'V2')
     )
     SELECT COUNT(*)::text AS mismatches FROM captured c FULL JOIN current_rows s ON s.id=c.ledger_entry_id
     WHERE c.ledger_entry_id IS NULL OR s.id IS NULL OR c.eligibility IS NULL
       OR (s.entry - ARRAY['canonicality_state','canonicality_verified_at','canonicality_observed_block_hash','canonicality_depth','canonicality_stable_block_number'])
          IS DISTINCT FROM (c.captured_row - ARRAY['latest_state','latest_state_at','canonicality_state','canonicality_verified_at','canonicality_observed_block_hash','canonicality_depth','canonicality_stable_block_number'])
       OR COALESCE(s.payout, 'null'::jsonb) IS DISTINCT FROM c.source_evidence->'payout'
       OR COALESCE(s.bank, 'null'::jsonb) IS DISTINCT FROM c.source_evidence->'bank'
       OR s.entry->>'canonicality_state' IS DISTINCT FROM c.eligibility->>'canonicalityState'
       OR (c.eligibility->>'eligibleForPayout' = 'true'
           AND s.id IN (SELECT ledger_entry_id FROM treasury_order_v2_held_entries))`,
    [jobId, attempt, cutoff, scope],
  );
  return result.rows[0]?.mismatches === '0';
}

/** Run the expensive read with a local deadline and no financial write locks. */
export async function compareCapturedSourcesWithTimeout(
  pool: Pool,
  jobId: string,
  attempt: number,
  cutoff: Date,
  scope: SettlementScope,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout='30s'");
    const matches = await capturedSourcesMatch(client, jobId, attempt, cutoff, scope);
    await client.query('COMMIT');
    return matches;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Fence starts only after all earlier source writers have completed. */
export async function captureQuiescentSourceGeneration(
  pool: Pool,
  scope: SettlementScope,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout='500ms'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='500ms'");
    await client.query(`LOCK TABLE ${exportSourceTables(scope).join(', ')} IN SHARE MODE NOWAIT`);
    const generation = await readSourceGeneration(client, scope);
    await client.query('COMMIT');
    return generation;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
