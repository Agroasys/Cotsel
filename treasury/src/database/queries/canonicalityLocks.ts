/** SPDX-License-Identifier: Apache-2.0 */
import type { PoolClient } from 'pg';
import type { ChainCanonicalityState } from '../../core/chainCanonicality';
import { assertSweepEntriesCanonical } from '../../core/sweepCanonicality';

type LockedCanonicality = {
  ledger_entry_id: number;
  canonicality_state: ChainCanonicalityState;
};

function assertLockedRowsCanonical(rows: LockedCanonicality[]): void {
  assertSweepEntriesCanonical(
    rows.map((row) => ({
      ledgerEntryId: row.ledger_entry_id,
      canonicalityState: row.canonicality_state,
    })),
  );
}

/**
 * WP-4 B-08 / PRES-05. Share-locks the ledger entry inside the caller's
 * transaction and refuses unless it is CANONICAL. An orphaning takes the same
 * row FOR UPDATE, so it either commits first and is seen here or waits until the
 * caller's decision has committed.
 */
export async function assertLedgerEntryCanonical(
  client: PoolClient,
  ledgerEntryId: number,
): Promise<void> {
  const result = await client.query<LockedCanonicality>(
    `SELECT id AS ledger_entry_id, canonicality_state
     FROM treasury_ledger_entries
     WHERE id = $1
     FOR SHARE`,
    [ledgerEntryId],
  );
  assertLockedRowsCanonical(result.rows);
}

/**
 * The same guarantee for every entry actively allocated to a sweep batch. After the money moved, an entry whose block
 * was replaced is proven by the entry that an approved resolution booked for the same money.
 */
export async function assertSweepBatchEntriesCanonical(
  client: PoolClient,
  sweepBatchId: number,
): Promise<void> {
  const result = await client.query<LockedCanonicality>(
    `SELECT e.id AS ledger_entry_id,
            CASE WHEN batch.status IN ('EXECUTED', 'HANDED_OFF') THEN COALESCE((
                   SELECT later.canonicality_state FROM treasury_order_v2_entry_successors s
                   JOIN treasury_ledger_entries later ON later.id = s.successor_id
                   WHERE s.ledger_entry_id = e.id), e.canonicality_state)
                 ELSE e.canonicality_state END AS canonicality_state
     FROM sweep_batch_entries sbe
     JOIN sweep_batches batch ON batch.id = sbe.sweep_batch_id
     JOIN treasury_ledger_entries e ON e.id = sbe.ledger_entry_id
     WHERE sbe.sweep_batch_id = $1
       AND sbe.allocation_status = 'ALLOCATED'
     ORDER BY e.id
     FOR SHARE OF e`,
    [sweepBatchId],
  );
  assertLockedRowsCanonical(result.rows);
}
