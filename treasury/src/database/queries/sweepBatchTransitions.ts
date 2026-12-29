import { assertSweepFinalityForProgression } from '../../core/sweepFinalityProgression';
import {
  assertFreshTreasuryFinalizedEvidence,
  type TreasuryFinalizedEvidence,
} from '../../core/finalizedTransaction';
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Sweep batch status transitions, including the WP-4 B-08 execution match,
 * which binds the on-chain claim and moves the batch to EXECUTED in one commit.
 */
import { CallerSafeError } from '@agroasys/shared-http';
import type { PoolClient } from 'pg';
import {
  assertSweepBatchRoleSeparation,
  assertSweepBatchTransition,
  sweepBatchActorRole,
} from '../../core/accountingPolicy';
import { sweepTransitionRequiresCanonicalEntries } from '../../core/sweepCanonicality';
import { assertTransitionApplied } from '../../core/transitionConcurrency';
import type { SweepBatch, SweepBatchStatus } from '../../types';
import { pool } from '../connection';
import { assertSweepBatchEntriesCanonical } from './chainCanonicality';
import { isSweepBatchHeld, withSweepRebinding } from './orderV2Resolutions';
import { listTransitionActors, recordTransitionActor } from './transitionActors';
import { upsertTreasuryClaimEventWith, type TreasuryClaimEventUpsert } from './treasuryClaims';

interface SweepBatchStatusUpdate {
  finalizedSweepEvidence?: TreasuryFinalizedEvidence;
  batchId: number;
  status: SweepBatchStatus;
  actor: string;
  matchedSweepTxHash?: string | null;
  matchedSweepBlockNumber?: string | null;
  matchedSweptAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export async function updateSweepBatchStatus(data: SweepBatchStatusUpdate): Promise<SweepBatch> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const batch = await applySweepBatchStatusUpdate(client, data);
    await client.query('COMMIT');
    return batch;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Clears an approved batch for the preparation of its withdrawal, and records when. */
export async function authorizeSweepExecution(
  batchId: number,
  actor: string,
): Promise<{
  batchId: number;
  batchKey: string;
  amountRaw: string;
  payoutReceiver: string;
  escrowAddress: string;
}> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<SweepBatch>(
      'SELECT * FROM sweep_batches WHERE id = $1 FOR UPDATE',
      [batchId],
    );
    const batch = result.rows[0];
    if (
      !batch ||
      batch.status !== 'APPROVED' ||
      !batch.approved_by ||
      !batch.payout_receiver_address ||
      batch.asset_symbol.trim().toUpperCase() !== 'USDC'
    ) {
      throw new CallerSafeError(
        'Exact execution requires an approved USDC batch and recorded payout receiver',
      );
    }
    assertSweepBatchRoleSeparation({
      nextStatus: 'EXECUTED',
      actor,
      createdBy: batch.created_by,
      approvalRequestedBy: batch.approval_requested_by,
      approvedBy: batch.approved_by,
      executedBy: batch.executed_by,
      transitionChain: await listTransitionActors(client, 'SWEEP_BATCH', batchId),
    });
    await assertSweepBatchEntriesCanonical(client, batchId);
    if (await isSweepBatchHeld(client, batchId))
      throw new CallerSafeError(`Sweep batch ${batchId} is held for custody and security`);
    const allocation = await client.query<{ amount: string; emitters: Array<string | null> }>(
      `SELECT COALESCE(SUM(sbe.entry_amount_raw::numeric), 0)::text AS amount,
              ARRAY_AGG(DISTINCT LOWER(e.log_address)) AS emitters
       FROM sweep_batch_entries sbe
       JOIN treasury_ledger_entries e ON e.id = sbe.ledger_entry_id
       WHERE sbe.sweep_batch_id = $1 AND sbe.allocation_status = 'ALLOCATED'`,
      [batchId],
    );
    const row = allocation.rows[0];
    if (
      !row ||
      !/^[1-9]\d*$/.test(row.amount) ||
      row.amount !== batch.expected_total_raw ||
      row.emitters?.length !== 1 ||
      !row.emitters[0]
    ) {
      throw new CallerSafeError(
        'Sweep batch must allocate its exact amount from one approved escrow',
      );
    }
    await client.query(
      'UPDATE sweep_batches SET exact_execution_authorized_at = clock_timestamp() WHERE id = $1',
      [batchId],
    );
    await client.query('COMMIT');
    return {
      batchId,
      batchKey: batch.batch_key,
      amountRaw: row.amount,
      payoutReceiver: batch.payout_receiver_address,
      escrowAddress: row.emitters[0],
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** The status update inside a caller's transaction, with the batch row locked. */
export async function applySweepBatchStatusUpdate(
  client: PoolClient,
  data: SweepBatchStatusUpdate,
): Promise<SweepBatch> {
  // The lock makes the checks below decide against the state this transaction
  // will actually write over, instead of a snapshot a racing caller has
  // already moved on from.
  const existingResult = await client.query<SweepBatch>(
    `SELECT *
     FROM sweep_batches
     WHERE id = $1
     FOR UPDATE`,
    [data.batchId],
  );
  const existing = existingResult.rows[0];

  if (!existing) {
    throw new CallerSafeError('Sweep batch not found');
  }

  const transitionChain = await listTransitionActors(client, 'SWEEP_BATCH', data.batchId);

  assertSweepBatchTransition(existing.status, data.status);
  assertSweepBatchRoleSeparation({
    nextStatus: data.status,
    actor: data.actor,
    createdBy: existing.created_by,
    approvalRequestedBy: existing.approval_requested_by,
    approvedBy: existing.approved_by,
    executedBy: existing.executed_by,
    transitionChain,
  });
  // WP-4 B-08 / PRES-05. Decided against the persisted verdict, under lock.
  if (sweepTransitionRequiresCanonicalEntries(data.status)) {
    await assertSweepBatchEntriesCanonical(client, data.batchId);
  }

  if (data.status === 'HANDED_OFF' || data.status === 'CLOSED')
    assertSweepFinalityForProgression(
      await withSweepRebinding(existing, client),
      data.finalizedSweepEvidence,
    );

  const approvalRequestedAt =
    data.status === 'PENDING_APPROVAL' ? new Date() : existing.approval_requested_at;
  const approvalRequestedBy =
    data.status === 'PENDING_APPROVAL' ? data.actor : existing.approval_requested_by;
  const approvedAt = data.status === 'APPROVED' ? new Date() : existing.approved_at;
  const approvedBy = data.status === 'APPROVED' ? data.actor : existing.approved_by;
  const executedBy = data.status === 'EXECUTED' ? data.actor : existing.executed_by;
  const closedAt = data.status === 'CLOSED' ? new Date() : existing.closed_at;
  const closedBy = data.status === 'CLOSED' ? data.actor : existing.closed_by;

  const result = await client.query<SweepBatch>(
    `UPDATE sweep_batches
     SET status = $2,
         approval_requested_at = $3,
         approval_requested_by = $4,
         approved_at = $5,
         approved_by = $6,
         matched_sweep_tx_hash = COALESCE($7, matched_sweep_tx_hash),
         matched_sweep_block_number = COALESCE($8, matched_sweep_block_number),
         matched_swept_at = COALESCE($9, matched_swept_at),
         executed_by = $10,
         closed_at = $11,
         closed_by = $12,
         metadata = CASE
           WHEN $13::jsonb = '{}'::jsonb THEN metadata
           ELSE metadata || $13::jsonb
         END,
         updated_at = NOW()
     WHERE id = $1
       AND status = $14
     RETURNING *`,
    [
      data.batchId,
      data.status,
      approvalRequestedAt,
      approvalRequestedBy,
      approvedAt,
      approvedBy,
      data.matchedSweepTxHash ?? null,
      data.matchedSweepBlockNumber ?? null,
      data.matchedSweptAt ?? null,
      executedBy,
      closedAt,
      closedBy,
      JSON.stringify(data.metadata ?? {}),
      existing.status,
    ],
  );

  // The expected-state predicate is the second half of the guarantee: even if
  // the lock were lost, a row that no longer holds the status this decision
  // was made against is not updated, and the loser is told so.
  assertTransitionApplied(
    result.rowCount,
    `Sweep batch ${data.batchId} changed state concurrently; retry the transition against the current state`,
  );

  const actorRole = sweepBatchActorRole(data.status);
  if (actorRole) {
    await recordTransitionActor(client, {
      subjectType: 'SWEEP_BATCH',
      subjectId: data.batchId,
      fromStatus: existing.status,
      toStatus: data.status,
      actor: data.actor,
      actorRole,
    });
  }

  return result.rows[0];
}

/**
 * WP-4 B-08. The claim match and the EXECUTED transition are one decision. As
 * two commits, a failure between them left the batch APPROVED with a claim
 * already bound to it, and a retry saw the bound claim and reported success
 * without ever executing the batch.
 */
export async function recordSweepBatchExecution(data: {
  finalizedEvidence: TreasuryFinalizedEvidence;
  claim: TreasuryClaimEventUpsert & { matchedSweepBatchId: number };
  actor: string;
  metadata?: Record<string, unknown>;
}): Promise<SweepBatch> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // The batch is locked before the claim row, the order the status update
    // takes it in, so a concurrent transition waits here instead of deadlocking.
    const locked = await client.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM sweep_batches WHERE id=$1 FOR UPDATE`,
      [data.claim.matchedSweepBatchId],
    );
    const lockedBatch = locked.rows[0];
    if (!lockedBatch) throw new Error('Sweep batch not found');
    assertFreshTreasuryFinalizedEvidence(
      data.finalizedEvidence,
      data.claim.txHash,
      String(data.claim.blockNumber),
    );
    const recorded = lockedBatch.metadata.settlementFinalizedEvidence as
      Record<string, unknown> | undefined;
    if (
      recorded &&
      (recorded.policyVersion !== data.finalizedEvidence.policyVersion ||
        recorded.chainId !== data.finalizedEvidence.chainId ||
        recorded.transactionHash !== data.finalizedEvidence.transactionHash ||
        recorded.blockNumber !== data.finalizedEvidence.blockNumber ||
        recorded.blockHash !== data.finalizedEvidence.blockHash)
    )
      throw new Error('Original finalized sweep evidence requires governed reconciliation');
    const claimEvent = await upsertTreasuryClaimEventWith(client, data.claim);
    const batch = await applySweepBatchStatusUpdate(client, {
      batchId: data.claim.matchedSweepBatchId,
      status: 'EXECUTED',
      actor: data.actor,
      matchedSweepTxHash: claimEvent.tx_hash,
      matchedSweepBlockNumber: String(claimEvent.block_number),
      matchedSweptAt: claimEvent.observed_at,
      metadata: {
        ...(data.metadata ?? {}),
        matchedTreasuryClaimEventId: claimEvent.source_event_id,
        settlementFinalizedEvidence: recorded ?? data.finalizedEvidence,
      },
    });
    // The status change waited for everything that was being written about this withdrawal.
    const lost = await client.query(
      `SELECT 1 FROM treasury_order_v2_fee_events
       WHERE 'order_v2:' || id = $1 AND orphaned_at IS NOT NULL`,
      [data.claim.sourceEventId],
    );
    if (lost.rows[0]) throw new CallerSafeError('The block of this withdrawal left the chain');

    await client.query('COMMIT');
    return batch;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The emitters of the batch's allocated entries. Every fee the batch sweeps was
 * accrued by the escrow that emitted its ledger event, so that escrow is the
 * only contract whose `TreasuryClaimed` log can prove the sweep.
 */
export async function listSweepBatchEntryLogAddresses(
  batchId: number,
): Promise<Array<string | null>> {
  const result = await pool.query<{ log_address: string | null }>(
    `SELECT DISTINCT LOWER(e.log_address) AS log_address
     FROM sweep_batch_entries sbe
     JOIN treasury_ledger_entries e ON e.id = sbe.ledger_entry_id
     WHERE sbe.sweep_batch_id = $1
       AND sbe.allocation_status = 'ALLOCATED'`,
    [batchId],
  );

  return result.rows.map((row: { log_address: string | null }) => row.log_address);
}
