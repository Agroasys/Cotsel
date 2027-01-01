/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { pool } from '../connection';

const MAX_RECORDS = 200;

export type TreasuryHistoryScope = 'entry' | 'batch';

export interface TreasuryHistoryRecord {
  id: string;
  kind:
    | 'payout_state'
    | 'allocation'
    | 'release'
    | 'provider_evidence'
    | 'batch_evidence'
    | 'conflict'
    | 'correction'
    | 'bank_confirmation'
    | 'realization';
  at: Date;
  status: string;
  /** The other claimed state of a conflict, or the state that a correction rejected. */
  otherStatus: string | null;
  actor: string | null;
  detail: string | null;
  evidenceReference: string | null;
  approvalReference: string | null;
  resolvesConflictId: number | null;
  /** Null for every kind except a conflict. */
  resolved: boolean | null;
  /** False for provider evidence that was kept but did not change the handoff. */
  applied: boolean | null;
}

export interface TreasuryRecordHistory {
  scope: TreasuryHistoryScope;
  recordId: number;
  records: TreasuryHistoryRecord[];
  complete: boolean;
}

/**
 * One chronology from the append-only owner tables. Provider metadata, payload hashes and external
 * account identifiers stay in Treasury. $1 is the ledger entry or null, $2 the sweep batch or null.
 */
const HISTORY_SQL = `
WITH batches AS (
  SELECT sweep_batch_id AS id FROM sweep_batch_entries WHERE ledger_entry_id = $1::int
  UNION
  SELECT $2::int WHERE $2::int IS NOT NULL
), history (
  source_id, kind, at, status, other_status, actor, detail,
  evidence_reference, approval_reference, resolves_conflict_id, resolved, applied
) AS (
  SELECT id, 'payout_state', created_at, state, NULL, actor, note, NULL, NULL, NULL::int,
    NULL::boolean, NULL::boolean
  FROM payout_lifecycle_events WHERE ledger_entry_id = $1::int
  UNION ALL
  SELECT id, 'allocation', created_at, 'ALLOCATED', NULL, allocated_by,
    'Ledger entry ' || ledger_entry_id || ' to batch ' || sweep_batch_id,
    NULL, NULL, NULL, NULL, NULL
  FROM sweep_batch_entries WHERE ledger_entry_id = $1::int OR sweep_batch_id = $2::int
  UNION ALL
  SELECT id, 'release', updated_at, allocation_status, NULL, released_by,
    COALESCE(release_note, 'Ledger entry ' || ledger_entry_id || ' from batch ' || sweep_batch_id),
    NULL, NULL, NULL, NULL, NULL
  FROM sweep_batch_entries
  WHERE released_by IS NOT NULL AND (ledger_entry_id = $1::int OR sweep_batch_id = $2::int)
  UNION ALL
  SELECT id, 'provider_evidence', observed_at, partner_status, NULL, partner_code, event_type,
    evidence_reference, NULL, NULL, NULL, NULL
  FROM treasury_partner_handoff_events WHERE ledger_entry_id = $1::int
  UNION ALL
  SELECT id, 'batch_evidence', observed_at, handoff_status, NULL, partner_name, transition,
    evidence_reference, NULL, NULL, NULL, applied
  FROM partner_handoff_events WHERE sweep_batch_id IN (SELECT id FROM batches)
  UNION ALL
  SELECT c.id, LOWER(c.record_type), c.observed_at, c.retained_status, c.conflicting_status,
    c.actor, c.detail, NULL, c.approval_reference, c.resolves_conflict_id,
    CASE WHEN c.record_type = 'CONFLICT' THEN EXISTS (
      SELECT 1 FROM treasury_partner_handoff_conflicts r WHERE r.resolves_conflict_id = c.id
    ) END, NULL
  FROM treasury_partner_handoff_conflicts c
  WHERE (c.scope = 'LEDGER_ENTRY' AND c.subject_id = $1::int)
     OR (c.scope = 'SWEEP_BATCH' AND c.subject_id IN (SELECT id FROM batches))
  UNION ALL
  SELECT id, 'bank_confirmation', confirmed_at, bank_state, NULL, actor, failure_code,
    evidence_reference, NULL, NULL, NULL, NULL
  FROM bank_payout_confirmations WHERE ledger_entry_id = $1::int
  UNION ALL
  SELECT id, 'realization', realized_at, realization_status, NULL, recognized_by, note,
    NULL, NULL, NULL, NULL, NULL
  FROM revenue_realizations WHERE ledger_entry_id = $1::int
)
SELECT kind || ':' || source_id AS id, kind, at, status, other_status AS "otherStatus", actor,
  detail, evidence_reference AS "evidenceReference", approval_reference AS "approvalReference",
  resolves_conflict_id AS "resolvesConflictId", resolved, applied
FROM history
ORDER BY at DESC, kind, source_id DESC
LIMIT ${MAX_RECORDS + 1}`;

const EXISTS_SQL = {
  entry: 'SELECT 1 FROM treasury_ledger_entries WHERE id = $1',
  batch: 'SELECT 1 FROM sweep_batches WHERE id = $1',
};

export async function getTreasuryRecordHistory(
  scope: TreasuryHistoryScope,
  recordId: number,
): Promise<TreasuryRecordHistory | null> {
  if (!(await pool.query(EXISTS_SQL[scope], [recordId])).rows.length) return null;
  const { rows } = await pool.query<TreasuryHistoryRecord>(
    HISTORY_SQL,
    scope === 'entry' ? [recordId, null] : [null, recordId],
  );
  return {
    scope,
    recordId,
    records: rows.slice(0, MAX_RECORDS),
    complete: rows.length <= MAX_RECORDS,
  };
}
