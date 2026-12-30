/** SPDX-License-Identifier: Apache-2.0 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { SettlementScope } from '../core/settlementScope';
import { pool as defaultPool } from './connection';

export interface ExportJob {
  id: string;
  caller_id: string;
  request_hash: string;
  cutoff: Date;
  scope: SettlementScope;
  status: 'BUILDING' | 'FAILED' | 'COMPLETE';
  attempt: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  access_expires_at: Date;
  updated_at: Date;
  candidate_count: string | null;
  candidate_amount_raw: string | null;
  failure_code: string | null;
  chain_context: Record<string, unknown> | null;
  reconciliation_context: Record<string, unknown> | null;
  ingestion_context: Record<string, unknown> | null;
}

/** Order escrow V2 money that an export leaves out. A quarantined fee has no ledger entry. */
/** Captured entries that are not confirmed money: they left the chain, or the evidence does not clear them. */
export interface SetAsideAmounts {
  orphanedCount: string;
  orphanedAmountRaw: string;
  blockedCount: string;
  blockedAmountRaw: string;
  /** Taken out of the books by an approved resolution. Another entry has the same money, or a person still decides. */
  reversedCount: string;
  reversedAmountRaw: string;
}

export interface OmittedOrderV2 {
  entryCount: string;
  entryAmountRaw: string;
  quarantinedFeeCount: string;
  quarantinedFeeAmountRaw: string;
}

export class ExportJobConflict extends Error {}
export class ExportJobLimit extends Error {}

/** Durable candidate capture. RPC and reconciliation reads never run in this transaction. */
export class ExportSnapshotStore {
  constructor(private readonly db: Pool = defaultPool) {}

  async create(
    caller: string,
    idempotencyKey: string,
    cutoff: Date,
    scope: SettlementScope = 'V1',
  ): Promise<ExportJob> {
    if (
      !caller ||
      caller.length > 600 ||
      !idempotencyKey ||
      idempotencyKey.length > 255 ||
      !Number.isFinite(cutoff.getTime())
    ) {
      throw new Error('Invalid export identity or cutoff');
    }
    const keyHash = createHash('sha256').update(idempotencyKey).digest('hex');
    const requestHash = createHash('sha256')
      .update(`treasury-export-v1|${cutoff.toISOString()}${scope === 'V1' ? '' : `|${scope}`}`)
      .digest('hex');
    const inserted = await this.db
      .query<ExportJob>(
        `INSERT INTO treasury_export_jobs
       (id, caller_id, idempotency_key_hash, request_hash, cutoff, scope, status, attempt, access_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'BUILDING', 1, NOW() + interval '24 hours')
       ON CONFLICT (caller_id, idempotency_key_hash) DO NOTHING RETURNING *`,
        [randomUUID(), caller, keyHash, requestHash, cutoff, scope],
      )
      .catch((error: unknown) => {
        if (error instanceof Error && error.message === 'treasury_export_storage_budget_exceeded')
          throw new ExportJobLimit('Export storage budget reached; contact the retention owner');
        throw error;
      });
    const existing =
      inserted.rows[0] ??
      (
        await this.db.query<ExportJob>(
          'SELECT * FROM treasury_export_jobs WHERE caller_id = $1 AND idempotency_key_hash = $2 AND access_expires_at > NOW()',
          [caller, keyHash],
        )
      ).rows[0];
    if (!existing) throw new ExportJobConflict('The idempotency key belongs to an expired export');
    if (existing.request_hash !== requestHash)
      throw new ExportJobConflict('Idempotency key is bound to a different export request');
    return existing;
  }

  async get(caller: string, jobId: string): Promise<ExportJob | null> {
    const result = await this.db.query<ExportJob>(
      'SELECT * FROM treasury_export_jobs WHERE id = $1 AND caller_id = $2 AND access_expires_at > NOW()',
      [jobId, caller],
    );
    return result.rows[0] ?? null;
  }

  /** Claim an abandoned or failed build. Each retry captures a fresh snapshot. */
  async claim(jobId: string, owner: string, leaseSeconds: number): Promise<ExportJob | null> {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1)
      throw new Error('Invalid lease duration');
    const result = await this.db.query<ExportJob>(
      `UPDATE treasury_export_jobs SET
         attempt = CASE WHEN status = 'FAILED' OR lease_owner IS NOT NULL THEN attempt + 1 ELSE attempt END,
         status = 'BUILDING', lease_owner = $2, lease_expires_at = NOW() + ($3 * interval '1 second'),
         candidate_count = NULL, candidate_amount_raw = NULL, failure_code = NULL, updated_at = NOW()
       WHERE id = $1 AND access_expires_at > NOW() AND status <> 'COMPLETE'
         AND (lease_owner IS NULL OR lease_expires_at <= NOW())
         AND (attempt < 3 OR (status='BUILDING' AND lease_owner IS NULL)) RETURNING *`,
      [jobId, owner, leaseSeconds],
    );
    if (!result.rows[0]) {
      await this.db.query(
        `UPDATE treasury_export_jobs SET status='FAILED', failure_code='ATTEMPT_BUDGET_EXCEEDED',
        lease_owner=NULL, lease_expires_at=NULL, updated_at=clock_timestamp()
        WHERE id=$1 AND attempt>=3 AND status<>'COMPLETE'
          AND (lease_owner IS NULL OR lease_expires_at <= clock_timestamp())`,
        [jobId],
      );
    }
    return result.rows[0] ?? null;
  }

  async listClearedTradeIds(jobId: string, attempt: number): Promise<string[]> {
    const result = await this.db.query<{ trade_id: string }>(
      `SELECT DISTINCT captured_row->>'trade_id' AS trade_id FROM treasury_export_rows
       WHERE job_id = $1 AND attempt = $2 AND eligibility->'reconciliationEvidence'->>'status' = 'CLEAR'`,
      [jobId, attempt],
    );
    return result.rows.map(({ trade_id }) => trade_id);
  }

  /** Adds up the judged rows of one attempt. */
  async sumSetAside(jobId: string, attempt: number): Promise<SetAsideAmounts> {
    const result = await this.db.query<SetAsideAmounts>(
      `SELECT COUNT(*) FILTER (WHERE orphaned)::text AS "orphanedCount",
              COALESCE(SUM(amount) FILTER (WHERE orphaned), 0)::text AS "orphanedAmountRaw",
              COUNT(*) FILTER (WHERE NOT orphaned AND reversed)::text AS "reversedCount",
              COALESCE(SUM(amount) FILTER (WHERE NOT orphaned AND reversed), 0)::text AS "reversedAmountRaw",
              COUNT(*) FILTER (WHERE NOT orphaned AND NOT reversed AND NOT payable)::text AS "blockedCount",
              COALESCE(SUM(amount) FILTER (WHERE NOT orphaned AND NOT reversed AND NOT payable), 0)::text AS "blockedAmountRaw"
       FROM (SELECT (captured_row->>'amount_raw')::numeric AS amount,
                    eligibility->>'canonicalityState' = 'ORPHANED' AS orphaned,
                    captured_row->>'reversed_by_resolution_id' IS NOT NULL AS reversed,
                    (eligibility->>'eligibleForPayout')::boolean AS payable
             FROM treasury_export_rows WHERE job_id = $1 AND attempt = $2) judged`,
      [jobId, attempt],
    );
    return result.rows[0];
  }

  /**
   * An export holds the entries of one settlement version, because each version has its own reconciliation run. It
   * states the order escrow V2 money that it left out. Version 1 leaves out all of it. Version 2 leaves out the fees
   * that were not in the books at the cutoff, also when an approved resolution booked them later.
   */
  async capture(jobId: string, owner: string, maxRows: number): Promise<void> {
    if (!Number.isSafeInteger(maxRows) || maxRows <= 5000 || maxRows > 1000000)
      throw new Error('Export job limit must be between 5001 and 1000000');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const locked = await client.query<ExportJob>(
        `SELECT * FROM treasury_export_jobs WHERE id = $1 AND status = 'BUILDING'
         AND lease_owner = $2 AND lease_expires_at > NOW() FOR UPDATE`,
        [jobId, owner],
      );
      const job = locked.rows[0];
      if (!job) throw new ExportJobConflict('Export build lease is unavailable');
      const totals = await client.query<{ count: string; total: string }>(
        `SELECT COUNT(*)::text AS count, COALESCE(SUM(amount_raw::numeric), 0)::text AS total
         FROM treasury_ledger_entries WHERE created_at <= $1 AND (order_v2_fee_event_id IS NOT NULL) = ($2 = 'V2')`,
        [job.cutoff, job.scope],
      );
      const { count, total } = totals.rows[0];
      if (BigInt(count) > BigInt(maxRows)) throw new Error('Export job size limit exceeded');
      await client.query(
        `INSERT INTO treasury_export_rows (job_id, attempt, position, ledger_entry_id, captured_row, source_evidence)
         SELECT $1, $2, row_number() OVER (ORDER BY e.created_at DESC, e.id DESC) - 1, e.id,
                to_jsonb(e) || jsonb_build_object('latest_state', p.state, 'latest_state_at', p.created_at),
                jsonb_build_object('payout', to_jsonb(p), 'bank', to_jsonb(b))
         FROM treasury_ledger_entries e
         LEFT JOIN LATERAL (SELECT * FROM payout_lifecycle_events WHERE ledger_entry_id=e.id ORDER BY created_at DESC, id DESC LIMIT 1) p ON TRUE
         LEFT JOIN LATERAL (SELECT * FROM bank_payout_confirmations WHERE ledger_entry_id=e.id ORDER BY confirmed_at DESC, id DESC LIMIT 1) b ON TRUE
         WHERE e.created_at <= $3 AND (e.order_v2_fee_event_id IS NOT NULL) = ($4 = 'V2')`,
        [jobId, job.attempt, job.cutoff, job.scope],
      );
      await client.query(
        'UPDATE treasury_export_jobs SET candidate_count=$2, candidate_amount_raw=$3, updated_at=NOW() WHERE id=$1',
        [jobId, count, total],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      await client.query(
        `UPDATE treasury_export_jobs SET status='FAILED', failure_code=$3, lease_owner=NULL,
         lease_expires_at=NULL, updated_at=NOW() WHERE id=$1 AND status='BUILDING' AND lease_owner=$2`,
        [
          jobId,
          owner,
          error instanceof Error && error.message === 'Export job size limit exceeded'
            ? 'JOB_SIZE_LIMIT_EXCEEDED'
            : 'CAPTURE_FAILED',
        ],
      );
      throw error;
    } finally {
      client.release();
    }
  }

  /** Money of version 2 that was known at the cutoff and that the rows of this export do not have. */
  async readOmittedOrderV2(cutoff: Date, scope: SettlementScope): Promise<OmittedOrderV2> {
    const omitted = await this.db.query<OmittedOrderV2>(
      `SELECT e.count AS "entryCount", e.total AS "entryAmountRaw",
                q.count AS "quarantinedFeeCount", q.total AS "quarantinedFeeAmountRaw"
         FROM (SELECT COUNT(*)::text AS count, COALESCE(SUM(amount_raw::numeric), 0)::text AS total
               FROM treasury_ledger_entries WHERE created_at <= $1 AND order_v2_fee_event_id IS NOT NULL
                 AND canonicality_state <> 'ORPHANED' AND reversed_by_resolution_id IS NULL AND $2 = 'V1') e,
              (SELECT COUNT(*)::text AS count, COALESCE(SUM(amount_raw::numeric), 0)::text AS total
               FROM treasury_order_v2_fee_events fee
               WHERE disposition <> 'SWEPT' AND orphaned_at IS NULL
                 -- The fee was known at the cutoff, if only in a block that was replaced afterwards.
                 AND EXISTS (SELECT 1 FROM treasury_order_v2_fee_events known
                   WHERE known.chain_id = fee.chain_id AND known.escrow_address = fee.escrow_address
                     AND known.order_key = fee.order_key AND known.created_at <= $1)
                 AND NOT EXISTS (SELECT 1 FROM treasury_ledger_entries entry
                   WHERE entry.order_v2_fee_event_id = fee.id AND entry.reversed_by_resolution_id IS NULL
                     AND entry.created_at <= $1)) q`,
      [cutoff, scope],
    );
    return omitted.rows[0];
  }
}
