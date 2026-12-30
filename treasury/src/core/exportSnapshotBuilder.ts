/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { pool as defaultPool } from '../database/connection';
import {
  ExportSnapshotStore,
  type ExportJob,
  type SetAsideAmounts,
} from '../database/exportSnapshotStore';
import {
  captureQuiescentSourceGeneration,
  compareCapturedSourcesWithTimeout,
  exportSourceTables,
  readSourceGeneration,
} from '../database/exportSnapshotVerification';
import type { LedgerEntryForExport } from '../database/queries/ledger';
import { TreasuryEligibilityService } from './exportEligibility';
import {
  sameReconciliationGate,
  type SnapshotEligibilityContext,
} from './exportEligibilityContext';
import type { TradeReconciliationGate } from './reconciliationGateTypes';

const BATCH_SIZE = 500;
const LEASE_SECONDS = 300;
const PUBLICATION_TRIES = 3;
const FAILURE_CODES: Record<string, string> = {
  'Export source guard unavailable': 'SOURCE_GUARD_UNAVAILABLE',
  'Captured ledger sources changed': 'SOURCE_CHANGED',
  'Finalized chain anchor changed or is unavailable': 'CHAIN_ANCHOR_CHANGED',
  'Finalized chain verification expired before publication': 'CHAIN_ANCHOR_EXPIRED',
  'Finalized chain anchor is unavailable': 'CHAIN_ANCHOR_UNAVAILABLE',
  'Canonical chain evidence is unavailable': 'CANONICALITY_UNAVAILABLE',
  'Reconciliation evidence changed or became unavailable': 'RECONCILIATION_CHANGED',
  'Reconciliation run changed during export construction': 'RECONCILIATION_CHANGED',
  'Reconciliation evidence changed during export construction': 'RECONCILIATION_CHANGED',
  'Reconciliation evidence is unavailable or incomplete': 'RECONCILIATION_UNAVAILABLE',
  'Ingestion evidence changed or became stale': 'INGESTION_CHANGED',
  'Ingestion evidence is unavailable or stale': 'INGESTION_UNAVAILABLE',
  'Export build lease was lost': 'LEASE_LOST',
};

interface PublishedStatement {
  setAside: SetAsideAmounts;
  clearedOrders: string[];
}

/** Builds a historical report. Financial actions must continue to use current eligibility. */
export class ExportSnapshotBuilder {
  private readonly store: ExportSnapshotStore;
  constructor(
    private readonly db: Pool = defaultPool,
    private readonly eligibility: TreasuryEligibilityService = new TreasuryEligibilityService(),
  ) {
    this.store = new ExportSnapshotStore(db);
  }

  async build(jobId: string, maxRows: number): Promise<boolean> {
    const owner = randomUUID();
    const job = await this.store.claim(jobId, owner, LEASE_SECONDS);
    if (!job) return false;
    try {
      await this.store.capture(jobId, owner, maxRows);
      const context = await this.eligibility.createSnapshotContext(job.scope);
      let position = 0;
      for (;;) {
        await this.renew(jobId, owner);
        const page = await this.db.query<{ position: string; captured_row: LedgerEntryForExport }>(
          `SELECT r.position::text, r.captured_row FROM treasury_export_rows r
           WHERE r.job_id=$1 AND r.attempt=$2 AND r.position >= $3 ORDER BY r.position LIMIT $4`,
          [jobId, job.attempt, position, BATCH_SIZE],
        );
        if (page.rows.length === 0) break;
        const verdicts = await this.eligibility.assessEntries(
          page.rows.map((row) => row.captured_row),
          context,
        );
        const records = page.rows.map((row) => {
          const verdict = verdicts.get(row.captured_row.id);
          const reconciliationEvidence = context.reconciliationByTradeId.get(
            row.captured_row.trade_id,
          );
          if (!verdict || !reconciliationEvidence)
            throw new Error('Eligibility evidence is incomplete');
          if (verdict.canonicalityState !== 'CANONICAL' && verdict.canonicalityState !== 'ORPHANED')
            throw new Error('Canonical chain evidence is unavailable');
          const exportBlockedReasons = verdict.eligibleForExport
            ? []
            : verdict.eligibleForPayout
              ? ['Payout state is not eligible for export']
              : verdict.blockedReasons;
          if (!verdict.eligibleForExport && exportBlockedReasons.length === 0)
            throw new Error('Eligibility evidence is incomplete');
          return {
            position: Number(row.position),
            eligibility: { ...verdict, exportBlockedReasons, reconciliationEvidence },
          };
        });
        await this.renew(jobId, owner);
        const saved = await this.db.query(
          `UPDATE treasury_export_rows r SET eligibility=v.eligibility
           FROM jsonb_to_recordset($3::jsonb) AS v(position bigint, eligibility jsonb), treasury_export_jobs j
           WHERE r.job_id=$1 AND r.attempt=$2 AND r.position=v.position AND j.id=r.job_id
             AND j.attempt=r.attempt AND j.status='BUILDING' AND j.lease_owner=$4 AND j.lease_expires_at > clock_timestamp()`,
          [jobId, job.attempt, JSON.stringify(records), owner],
        );
        if (saved.rowCount !== records.length) throw new Error('Export build lease was lost');
        position = Number(page.rows[page.rows.length - 1].position) + 1;
      }
      if (!context.reconciliationRunKey) {
        await this.eligibility.establishSnapshotRunAnchor(context);
        await this.eligibility.verifySnapshotContext(context);
      }
      position = 0;
      for (;;) {
        await this.renew(jobId, owner);
        const evidence = await this.db.query<{
          position: string;
          trade_id: string;
          gate: TradeReconciliationGate;
        }>(
          `SELECT r.position::text, r.captured_row->>'trade_id' AS trade_id,
                  r.eligibility->'reconciliationEvidence' AS gate
           FROM treasury_export_rows r WHERE r.job_id=$1 AND r.attempt=$2 AND r.position >= $3
           ORDER BY r.position LIMIT $4`,
          [jobId, job.attempt, position, BATCH_SIZE],
        );
        if (evidence.rows.length === 0) break;
        context.reconciliationByTradeId.clear();
        for (const row of evidence.rows) {
          const previous = context.reconciliationByTradeId.get(row.trade_id);
          if (!row.gate || (previous && !sameReconciliationGate(previous, row.gate))) {
            throw new Error('Reconciliation evidence changed during export construction');
          }
          context.reconciliationByTradeId.set(row.trade_id, row.gate);
        }
        await this.eligibility.verifySnapshotContext(context);
        position = Number(evidence.rows[evidence.rows.length - 1].position) + 1;
      }
      await this.eligibility.verifySnapshotContext(context);
      await this.renew(jobId, owner);
      const setAside = await this.store.sumSetAside(jobId, job.attempt);
      const clearedOrders =
        job.scope === 'V2' ? await this.store.listClearedTradeIds(jobId, job.attempt) : [];
      const statement = { setAside, clearedOrders };
      // A write to the other settlement version moves the same markers. The step is then repeated from its comparison,
      // which still refuses every change to the rows of this export.
      let tries = PUBLICATION_TRIES;
      while (!(await this.publish(job, owner, context, statement))) {
        if (--tries === 0) throw new Error('Captured ledger sources changed');
        await this.renew(jobId, owner);
      }
      return true;
    } catch (error) {
      await this.db.query(
        `UPDATE treasury_export_jobs SET status='FAILED', failure_code=$3, lease_owner=NULL,
         lease_expires_at=NULL, updated_at=NOW() WHERE id=$1 AND status='BUILDING' AND lease_owner=$2`,
        [
          jobId,
          owner,
          error instanceof Error
            ? (FAILURE_CODES[error.message] ?? 'CONSTRUCTION_FAILED')
            : 'CONSTRUCTION_FAILED',
        ],
      );
      throw error;
    }
  }

  /** Completes the export. False when a source table was written after the comparison, so nothing was published. */
  private async publish(
    job: ExportJob,
    owner: string,
    context: SnapshotEligibilityContext,
    statement: PublishedStatement,
  ): Promise<boolean> {
    const generation = await captureQuiescentSourceGeneration(this.db, job.scope);
    if (
      !(await compareCapturedSourcesWithTimeout(
        this.db,
        job.id,
        job.attempt,
        job.cutoff,
        job.scope,
      ))
    )
      throw new Error('Captured ledger sources changed');
    // Read here and not with the rows: a fee can be lost and come back while the rows are judged.
    const omittedOrderV2 = await this.store.readOmittedOrderV2(job.cutoff, job.scope);
    // Cross-database evidence verification never holds financial table locks.
    const client = await this.db.connect();
    try {
      await this.eligibility.verifyPublicationContext(context, client, statement.clearedOrders);
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '250ms'");
      await client.query("SET LOCAL statement_timeout = '30s'");
      const locked = await client.query(
        `SELECT id FROM treasury_export_jobs WHERE id=$1 AND status='BUILDING' AND attempt=$2
           AND lease_owner=$3 AND lease_expires_at > clock_timestamp() FOR UPDATE`,
        [job.id, job.attempt, owner],
      );
      if (locked.rowCount !== 1) throw new Error('Export build lease was lost');
      const completed = await client.query(
        `UPDATE treasury_export_jobs SET status='COMPLETE', completed_at=clock_timestamp(), lease_owner=NULL,
           lease_expires_at=NULL, chain_context=$3::jsonb, reconciliation_context=$4::jsonb,
           ingestion_context=$5::jsonb, updated_at=clock_timestamp()
           WHERE id=$1 AND lease_owner=$2 AND lease_expires_at > clock_timestamp()`,
        [
          job.id,
          owner,
          JSON.stringify({
            ...context.heads,
            finalizedBlockHash: context.finalizedBlockHash,
            verifiedAt: context.chainVerifiedAt ?? null,
          }),
          JSON.stringify({
            runKey: context.reconciliationRunKey,
            reconciliationRunAnchor: context.reconciliationRunAnchor ?? null,
            omittedOrderV2,
            setAside: statement.setAside,
          }),
          JSON.stringify(context.ingestion),
        ],
      );
      if (completed.rowCount !== 1) throw new Error('Export build lease was lost');
      // All expensive retained-row validation has finished. Completion remains
      // uncommitted until the source fence succeeds.
      await client.query("SET LOCAL statement_timeout = '500ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '500ms'");
      await client.query(
        `LOCK TABLE ${exportSourceTables(job.scope).join(', ')} IN SHARE MODE NOWAIT`,
      );
      if (generation !== (await readSourceGeneration(client, job.scope))) {
        await client.query('ROLLBACK');
        return false;
      }
      if (!context.chainVerifiedAt || Date.now() - context.chainVerifiedAt.getTime() > 30_000)
        throw new Error('Finalized chain verification expired before publication');
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async renew(jobId: string, owner: string): Promise<void> {
    const result = await this.db.query(
      `UPDATE treasury_export_jobs SET lease_expires_at=clock_timestamp() + ($3 * interval '1 second'), updated_at=clock_timestamp()
       WHERE id=$1 AND status='BUILDING' AND lease_owner=$2 AND lease_expires_at > clock_timestamp()`,
      [jobId, owner, LEASE_SECONDS],
    );
    if (result.rowCount !== 1) throw new Error('Export build lease was lost');
  }
}
