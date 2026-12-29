/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Takes back a batch of order escrow V2 fees that never paid out, so that its fees can go into another one.
 */
import { CallerSafeError } from '@agroasys/shared-http';
import { treasurySweepBatchReference } from '@agroasys/sdk';
import { assertSweepBatchVoidSeparation } from '../../core/accountingPolicy';
import type { SweepBatch } from '../../types';
import { pool } from '../connection';
import { applySweepBatchStatusUpdate } from './sweepBatchTransitions';
import { listTransitionActors } from './transitionActors';

export interface VoidSweepBatch {
  batchId: number;
  /** The last authorization that the caller checked against the chain. */
  authorizedAt: Date | null;
  actor: string;
  reason: string;
  evidenceReference: string;
}

export async function voidOrderV2SweepBatch(data: VoidSweepBatch): Promise<SweepBatch> {
  const { batchId, authorizedAt, actor, reason, evidenceReference } = data;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query<SweepBatch>(
      'SELECT * FROM sweep_batches WHERE id = $1 FOR UPDATE',
      [batchId],
    );
    const batch = locked.rows[0];
    if (!batch) throw new CallerSafeError('Sweep batch not found');
    assertSweepBatchVoidSeparation(
      batch,
      await listTransitionActors(client, 'SWEEP_BATCH', batchId),
      actor,
    );
    if (batch.exact_execution_authorized_at?.getTime() !== authorizedAt?.getTime())
      throw new CallerSafeError('The withdrawal of this batch was prepared again. Try again later');
    const others = await client.query(
      `SELECT 1 FROM sweep_batch_entries a JOIN treasury_ledger_entries e ON e.id = a.ledger_entry_id
       WHERE a.sweep_batch_id = $1 AND e.order_v2_fee_event_id IS NULL LIMIT 1`,
      [batchId],
    );
    if (others.rows[0])
      throw new CallerSafeError('Only a batch of order escrow V2 fees can be voided');
    // Also a withdrawal that left the chain, or that Treasury could not read completely.
    const withdrawn = await client.query(
      'SELECT 1 FROM treasury_order_v2_fee_events WHERE sweep_batch_reference = $1 LIMIT 1',
      [treasurySweepBatchReference(batchId, batch.batch_key)],
    );
    if (withdrawn.rows[0])
      throw new CallerSafeError('The escrow paid this batch out, so it cannot be voided');

    // Before the entries are released: a held batch is refused by its entries.
    const voided = await applySweepBatchStatusUpdate(client, {
      batchId,
      status: 'VOID',
      actor,
      metadata: { voided: { actor, reason, evidenceReference } },
    });
    const released = await client.query<{ ledger_entry_id: number }>(
      `UPDATE sweep_batch_entries
       SET allocation_status = 'RELEASED', released_by = $2, release_note = $3, updated_at = NOW()
       WHERE sweep_batch_id = $1 AND allocation_status = 'ALLOCATED'
       RETURNING ledger_entry_id`,
      [batchId, actor, reason],
    );
    // A fee whose block left the chain kept its payout only because this batch used it.
    await client.query(
      `INSERT INTO payout_lifecycle_events (ledger_entry_id, state, note, actor)
       SELECT entry.id, 'CANCELLED', 'The block of the fee left the chain, and its batch was voided', $2
       FROM treasury_ledger_entries entry
       CROSS JOIN LATERAL (SELECT state FROM payout_lifecycle_events p WHERE p.ledger_entry_id = entry.id
                           ORDER BY p.created_at DESC, p.id DESC LIMIT 1) latest
       WHERE entry.id = ANY($1) AND entry.canonicality_state = 'ORPHANED'
         AND latest.state IN ('PENDING_REVIEW', 'READY_FOR_EXTERNAL_HANDOFF')
         AND NOT EXISTS (SELECT 1 FROM treasury_order_v2_used_entries used WHERE used.ledger_entry_id = entry.id)`,
      [released.rows.map((row: { ledger_entry_id: number }) => row.ledger_entry_id), actor],
    );
    await client.query('COMMIT');
    return voided;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
