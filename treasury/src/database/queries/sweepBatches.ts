/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { treasurySweepBatchReference } from '@agroasys/sdk';
import { CallerSafeError } from '@agroasys/shared-http';
import { assertBatchAllocationAllowed } from '../../core/accountingPolicy';
import {
  assertAllocationWithinLedgerAmount,
  assertCanonicalRawAmount,
} from '../../core/canonicalAmount';
import { sumAllocatedEntryAmountRaw } from '../../core/sweepBatchAmounts';
import { rejectConcurrentWrite } from '../../core/transitionConcurrency';
import type {
  AccountingPeriod,
  AccountingPeriodStatus,
  LedgerEntry,
  PartnerHandoff,
  SweepBatch,
  SweepBatchDetail,
  SweepBatchEntry,
  SweepBatchStatus,
  SweepBatchWithPeriod,
  TreasuryClaimEvent,
} from '../../types';
import { pool } from '../connection';
import { getLedgerEntryAccountingProjection } from './accountingProjections';
import { assertLedgerEntryCanonical } from './chainCanonicality';
import { explainFeeUsedTwice } from './ledger';

export async function createSweepBatch(data: {
  batchKey: string;
  accountingPeriodId: number;
  assetSymbol: string;
  expectedTotalRaw: string;
  payoutReceiverAddress?: string | null;
  createdBy: string;
  metadata?: Record<string, unknown>;
}): Promise<SweepBatch> {
  assertCanonicalRawAmount(data.expectedTotalRaw, 'expectedTotalRaw');

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Locked for the same reason as the allocation path below: an OPEN period
    // read without the lock can be closed before this insert commits.
    const periodResult = await client.query<AccountingPeriod>(
      `SELECT *
       FROM accounting_periods
       WHERE id = $1
       FOR UPDATE`,
      [data.accountingPeriodId],
    );
    const period = periodResult.rows[0];

    if (!period) {
      throw new CallerSafeError('Accounting period not found');
    }

    if (period.status !== 'OPEN') {
      throw new CallerSafeError(
        `Sweep batch creation requires an OPEN accounting period; received ${period.status}`,
      );
    }

    const result = await client.query<SweepBatch>(
      `INSERT INTO sweep_batches (
          batch_key,
          accounting_period_id,
          asset_symbol,
          status,
          expected_total_raw,
          payout_receiver_address,
          created_by,
          metadata,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())
        RETURNING *`,
      [
        data.batchKey,
        data.accountingPeriodId,
        data.assetSymbol,
        'DRAFT',
        data.expectedTotalRaw,
        data.payoutReceiverAddress ?? null,
        data.createdBy,
        JSON.stringify(data.metadata ?? {}),
      ],
    );

    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getSweepBatchById(id: number): Promise<SweepBatch | null> {
  const result = await pool.query<SweepBatch>(
    `SELECT *
     FROM sweep_batches
     WHERE id = $1`,
    [id],
  );

  return result.rows[0] || null;
}

export async function listSweepBatches(params: {
  accountingPeriodId?: number;
  status?: SweepBatchStatus;
  limit: number;
  offset: number;
}): Promise<SweepBatchWithPeriod[]> {
  const values: Array<string | number> = [];
  const filters: string[] = [];

  if (params.accountingPeriodId !== undefined) {
    values.push(params.accountingPeriodId);
    filters.push(`b.accounting_period_id = $${values.length}`);
  }

  if (params.status) {
    values.push(params.status);
    filters.push(`b.status = $${values.length}`);
  }

  values.push(params.limit);
  const limitParam = `$${values.length}`;
  values.push(params.offset);
  const offsetParam = `$${values.length}`;
  const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

  const result = await pool.query<SweepBatchWithPeriod>(
    `SELECT
        b.*,
        p.period_key AS accounting_period_key,
        p.status AS accounting_period_status
      FROM sweep_batches b
      JOIN accounting_periods p ON p.id = b.accounting_period_id
      ${whereClause}
      ORDER BY b.created_at DESC, b.id DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}`,
    values,
  );

  return result.rows;
}

export async function getPartnerHandoffByBatchId(batchId: number): Promise<PartnerHandoff | null> {
  const result = await pool.query<PartnerHandoff>(
    `SELECT *
     FROM partner_handoffs
     WHERE sweep_batch_id = $1`,
    [batchId],
  );

  return result.rows[0] || null;
}

export async function getTreasuryClaimEventByBatchId(
  batchId: number,
): Promise<TreasuryClaimEvent | null> {
  const result = await pool.query<TreasuryClaimEvent>(
    `SELECT *
     FROM treasury_claim_events
     WHERE matched_sweep_batch_id = $1`,
    [batchId],
  );

  return result.rows[0] || null;
}

export async function getTreasuryClaimEventByTxHash(
  txHash: string,
): Promise<TreasuryClaimEvent | null> {
  const result = await pool.query<TreasuryClaimEvent>(
    `SELECT *
     FROM treasury_claim_events
     WHERE tx_hash = $1`,
    [txHash],
  );

  return result.rows[0] || null;
}

export async function getSweepBatchDetail(batchId: number): Promise<SweepBatchDetail | null> {
  const batchResult = await pool.query<SweepBatchWithPeriod>(
    `SELECT
        b.*,
        p.period_key AS accounting_period_key,
        p.status AS accounting_period_status
      FROM sweep_batches b
      JOIN accounting_periods p ON p.id = b.accounting_period_id
      WHERE b.id = $1`,
    [batchId],
  );

  const batch = batchResult.rows[0];
  if (!batch) {
    return null;
  }

  const [links, partnerHandoff] = await Promise.all([
    (async () => {
      const allocations = await listSweepBatchEntries(batchId);
      const projections = await Promise.all(
        allocations.map((link) => getLedgerEntryAccountingProjection(link.ledger_entry_id)),
      );
      return allocations
        .map((link, index) => {
          const projection = projections[index];
          return projection ? { ...projection, allocated_amount_raw: link.entry_amount_raw } : null;
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    })(),
    getPartnerHandoffByBatchId(batchId),
  ]);

  const allocatedAmountRaw = sumAllocatedEntryAmountRaw(links);

  return {
    batch,
    entries: links,
    partnerHandoff,
    totals: {
      allocatedAmountRaw,
      entryCount: links.length,
    },
  };
}

export async function addSweepBatchEntry(data: {
  sweepBatchId: number;
  ledgerEntryId: number;
  allocatedBy: string;
  entryAmountRaw?: string;
}): Promise<SweepBatchEntry> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // `assertBatchAllocationAllowed` decides on the period status as well as the
    // batch status, so locking the batch alone left a real race: a close could
    // commit between this read and the insert, stranding a new allocation in a
    // closed period. Both rows are locked, and every path that needs both takes
    // the period first so a close and an allocation queue rather than deadlock.
    const periodLookup = await client.query<{ accounting_period_id: number }>(
      `SELECT accounting_period_id
       FROM sweep_batches
       WHERE id = $1`,
      [data.sweepBatchId],
    );

    if (!periodLookup.rows[0]) {
      throw new CallerSafeError('Sweep batch not found');
    }

    await client.query(`SELECT id FROM accounting_periods WHERE id = $1 FOR UPDATE`, [
      periodLookup.rows[0].accounting_period_id,
    ]);

    const batchResult = await client.query<
      SweepBatch & { accounting_period_status: AccountingPeriodStatus }
    >(
      `SELECT b.*, p.status AS accounting_period_status
       FROM sweep_batches b
       JOIN accounting_periods p ON p.id = b.accounting_period_id
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [data.sweepBatchId],
    );
    const batch = batchResult.rows[0];

    if (!batch) {
      throw new CallerSafeError('Sweep batch not found');
    }

    assertBatchAllocationAllowed({
      periodStatus: batch.accounting_period_status,
      batchStatus: batch.status,
    });

    const ledgerEntryResult = await client.query<LedgerEntry>(
      `SELECT *
       FROM treasury_ledger_entries
       WHERE id = $1`,
      [data.ledgerEntryId],
    );
    const ledgerEntry = ledgerEntryResult.rows[0];

    if (!ledgerEntry) {
      throw new CallerSafeError('Ledger entry not found');
    }
    await assertLedgerEntryCanonical(client, data.ledgerEntryId);
    if (ledgerEntry.order_v2_fee_event_id)
      await client.query('UPDATE sweep_batches SET order_v2_reference = $2 WHERE id = $1', [
        batch.id,
        treasurySweepBatchReference(batch.id, batch.batch_key),
      ]);

    const existingAllocation = await client.query<SweepBatchEntry>(
      `SELECT *
       FROM sweep_batch_entries
       WHERE ledger_entry_id = $1
         AND allocation_status = 'ALLOCATED'`,
      [data.ledgerEntryId],
    );

    if (existingAllocation.rows[0]) {
      throw new CallerSafeError('Ledger entry is already allocated to an active sweep batch');
    }

    // One batch is one withdrawal from one escrow, so it cannot pay out entries of both versions.
    const otherVersion = await client.query(
      `SELECT 1 FROM sweep_batch_entries allocated
       JOIN treasury_ledger_entries entry ON entry.id = allocated.ledger_entry_id
       WHERE allocated.sweep_batch_id = $1 AND allocated.allocation_status = 'ALLOCATED'
         AND (entry.order_v2_fee_event_id IS NULL) <>
             (SELECT order_v2_fee_event_id IS NULL FROM treasury_ledger_entries WHERE id = $2)
       LIMIT 1`,
      [data.sweepBatchId, data.ledgerEntryId],
    );
    if (otherVersion.rows[0]) {
      throw new CallerSafeError('A sweep batch cannot hold fees of two escrow versions');
    }

    // Both rows are read inside this transaction, so the bound is checked
    // against the same ledger amount the allocation is written against.
    const entryAmountRaw = data.entryAmountRaw ?? ledgerEntry.amount_raw;
    assertAllocationWithinLedgerAmount({
      entryAmountRaw,
      ledgerAmountRaw: ledgerEntry.amount_raw,
      ledgerEntryId: data.ledgerEntryId,
    });

    // Two callers can clear the read above at the same time; the partial unique
    // index on active allocations decides the winner, and the loser gets the
    // same answer it would have got from the read.
    const result = await rejectConcurrentWrite(
      async () =>
        client.query<SweepBatchEntry>(
          `INSERT INTO sweep_batch_entries (
          sweep_batch_id,
          ledger_entry_id,
          allocation_status,
          entry_amount_raw,
          allocated_by,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())
        RETURNING *`,
          [data.sweepBatchId, data.ledgerEntryId, 'ALLOCATED', entryAmountRaw, data.allocatedBy],
        ),
      'Ledger entry is already allocated to an active sweep batch',
    );

    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw explainFeeUsedTwice(error);
  } finally {
    client.release();
  }
}

export async function listSweepBatchEntries(batchId: number): Promise<SweepBatchEntry[]> {
  const result = await pool.query<SweepBatchEntry>(
    `SELECT *
     FROM sweep_batch_entries
     WHERE sweep_batch_id = $1
     ORDER BY created_at ASC, id ASC`,
    [batchId],
  );

  return result.rows;
}
