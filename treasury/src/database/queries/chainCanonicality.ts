/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Persistence for WP-4 B-08 / FAIL-06 chain-canonicality verdicts.
 *
 * A verdict is only worth as much as the record behind it, so the orphaning
 * path writes the evidence row, the revoked entry and the replay watermark in
 * one transaction. A partial write here is the failure the control exists to
 * prevent: an entry marked orphaned with no evidence cannot be reviewed, and
 * evidence with no revocation leaves the entry payable.
 */
import { pool } from '../connection';
import type { PoolClient } from 'pg';
import type { ChainMismatchReason } from '../../core/chainCanonicality';
import type {
  ChainCanonicalityCounts,
  ChainCanonicalityState,
  LedgerChainReorgEvent,
} from '../../core/chainCanonicality';
import { assertSweepEntriesCanonical } from '../../core/sweepCanonicality';
import { canTransition } from '../../core/payout';
import type { PayoutState } from '../../types';

/**
 * Promotes an entry to CANONICAL and reports the state the row actually ended
 * in.
 *
 * The caller must not assume the promotion happened. A concurrent assessment
 * can orphan this entry between the read that produced the verdict and this
 * write; the `ORPHANED` guard then matches no row and the update silently does
 * nothing. Returning the resulting state -- read under the same row lock that
 * the update takes -- is what lets the caller fail closed instead of treating a
 * revoked entry as eligible.
 */
export async function markLedgerEntryCanonical(data: {
  ledgerEntryId: number;
  blockHash: string;
  logIndex: number;
  logAddress: string;
  logIdentityHash: string;
  stableBlockNumber: number;
}): Promise<{ state: ChainCanonicalityState }> {
  const client: PoolClient = await pool.connect();

  try {
    await client.query('BEGIN');

    const locked = await client.query<{ canonicality_state: ChainCanonicalityState }>(
      `SELECT canonicality_state
       FROM treasury_ledger_entries
       WHERE id = $1
       FOR UPDATE`,
      [data.ledgerEntryId],
    );

    const current = locked.rows[0]?.canonicality_state;
    if (current === undefined) {
      await client.query('COMMIT');
      return { state: 'UNVERIFIED' };
    }

    if (current === 'ORPHANED') {
      await client.query('COMMIT');
      return { state: 'ORPHANED' };
    }

    const updated = await client.query<{ canonicality_state: ChainCanonicalityState }>(
      `UPDATE treasury_ledger_entries
       SET canonicality_state = 'CANONICAL',
           block_hash = $2,
           log_index = $3,
           log_address = $4,
           log_identity_hash = $5,
           canonicality_verified_at = NOW(),
           canonicality_observed_block_hash = $2,
           canonicality_depth = NULL,
           canonicality_stable_block_number = $6
       WHERE id = $1
       RETURNING canonicality_state`,
      [
        data.ledgerEntryId,
        data.blockHash,
        data.logIndex,
        data.logAddress,
        data.logIdentityHash,
        data.stableBlockNumber,
      ],
    );

    await client.query('COMMIT');
    return { state: updated.rows[0]?.canonicality_state ?? 'UNVERIFIED' };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The `ORPHANED` guard above is the important half of this pair. Once the chain
 * has contradicted an entry, a later run that happens to read a matching
 * receipt must not silently clear the revocation; returning an entry to service
 * is an approved correction, not a side effect of a retry.
 */
export async function recordLedgerEntryOrphaned(
  data: OrphanedEntry,
): Promise<{ evidenceId: number; payoutCancelled: boolean }> {
  const client: PoolClient = await pool.connect();

  try {
    await client.query('BEGIN');

    const components = await lockOrderV2FeeComponents(client, data.ledgerEntryId);
    const own = components.find(({ id }) => id === data.ledgerEntryId);
    if (own?.canonicality_state === 'ORPHANED') {
      const known = await client.query<{ id: number }>(
        'SELECT max(id) AS id FROM treasury_chain_reorg_events WHERE ledger_entry_id = $1',
        [data.ledgerEntryId],
      );
      await client.query('COMMIT');
      return { evidenceId: known.rows[0].id, payoutCancelled: false };
    }

    const revoked = await revokeEntry(client, data);
    for (const component of components) {
      if (component === own || component.canonicality_state === 'ORPHANED') continue;
      await revokeEntry(client, {
        ...data,
        ledgerEntryId: component.id,
        entryKey: component.entry_key,
        cancelFromState: canTransition(component.payout_state, 'CANCELLED')
          ? component.payout_state
          : null,
      });
    }

    // The earning is gone with its block, so the order can no longer count it.
    await client.query(
      `UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW()
       WHERE orphaned_at IS NULL
         AND id = (SELECT order_v2_fee_event_id FROM treasury_ledger_entries WHERE id = $1)`,
      [data.ledgerEntryId],
    );

    // Replay from the affected height so the canonical events that now occupy
    // it are ingested. The watermark only ever moves backwards here; a run that
    // has already passed this block must return to it. Every cursor is written,
    // also one below the block: that waits for a run which is saving its cursor
    // right now, and then takes back what that run saved. The worker locks these
    // rows in its own order, so the table lock comes first: no row is held while
    // this waits for another.
    await client.query('LOCK TABLE treasury_ingestion_state IN EXCLUSIVE MODE');
    await client.query(
      `UPDATE treasury_ingestion_state
       SET next_block_number = LEAST(next_block_number, $1),
           updated_at = NOW()`,
      [data.blockNumber],
    );

    await client.query('COMMIT');
    return revoked;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * One Order Escrow V2 fee is one event on the chain and several ledger entries. The event is there or it is not,
 * so its entries lose their standing together. Empty for an entry of version 1.
 */
async function lockOrderV2FeeComponents(client: PoolClient, ledgerEntryId: number) {
  const components = await client.query<{
    id: number;
    entry_key: string;
    canonicality_state: ChainCanonicalityState;
    payout_state: PayoutState | null;
  }>(
    `SELECT e.id, e.entry_key, e.canonicality_state,
            (SELECT p.state FROM payout_lifecycle_events p WHERE p.ledger_entry_id = e.id
             ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS payout_state
     FROM treasury_ledger_entries e
     WHERE e.order_v2_fee_event_id = (SELECT order_v2_fee_event_id FROM treasury_ledger_entries WHERE id = $1)
     ORDER BY e.id
     FOR UPDATE OF e`,
    [ledgerEntryId],
  );
  return components.rows;
}

interface OrphanedEntry {
  ledgerEntryId: number;
  entryKey: string;
  tradeId: string;
  txHash: string;
  blockNumber: number;
  expectedBlockHash: string | null;
  observedBlockHash: string | null;
  observedBlockNumber: number | null;
  observedLogIndex: number | null;
  reorgDepth: number;
  stableBlockNumber: number;
  mismatchReason: ChainMismatchReason;
  detail: string;
  cancelFromState: PayoutState | null;
  actor: string;
}

async function revokeEntry(
  client: PoolClient,
  data: OrphanedEntry,
): Promise<{ evidenceId: number; payoutCancelled: boolean }> {
  const evidence = await client.query<{ id: number }>(
    `INSERT INTO treasury_chain_reorg_events (
          ledger_entry_id,
          entry_key,
          trade_id,
          tx_hash,
          block_number,
          expected_block_hash,
          observed_block_hash,
          observed_block_number,
          observed_log_index,
          reorg_depth,
          stable_block_number,
          mismatch_reason,
          detail
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING id`,
    [
      data.ledgerEntryId,
      data.entryKey,
      data.tradeId,
      data.txHash,
      data.blockNumber,
      data.expectedBlockHash,
      data.observedBlockHash,
      data.observedBlockNumber,
      data.observedLogIndex,
      data.reorgDepth,
      data.stableBlockNumber,
      data.mismatchReason,
      data.detail,
    ],
  );

  await client.query(
    `UPDATE treasury_ledger_entries
       SET canonicality_state = 'ORPHANED',
           canonicality_verified_at = NOW(),
           canonicality_observed_block_hash = $2,
           canonicality_depth = $3,
           canonicality_stable_block_number = $4
       WHERE id = $1`,
    [data.ledgerEntryId, data.observedBlockHash, data.reorgDepth, data.stableBlockNumber],
  );

  // Revoking eligibility is the guarantee; cancelling the lifecycle is the
  // operator-visible consequence where the lifecycle can still move. An entry
  // already in a terminal state keeps it -- money that has left cannot be
  // un-sent by a state write -- and stays blocked on the canonicality axis
  // until an approved correction.
  let payoutCancelled = false;
  if (data.cancelFromState !== null) {
    await client.query(
      `INSERT INTO payout_lifecycle_events (ledger_entry_id, state, note, actor)
         VALUES ($1, 'CANCELLED', $2, $3)`,
      [
        data.ledgerEntryId,
        `Chain canonicality revoked (${data.mismatchReason}): ${data.detail}`,
        data.actor,
      ],
    );
    payoutCancelled = true;
  }

  return { evidenceId: evidence.rows[0].id, payoutCancelled };
}

export async function listChainReorgEvents(params: {
  ledgerEntryId?: number;
  limit: number;
}): Promise<LedgerChainReorgEvent[]> {
  const values: Array<number> = [];
  let filter = '';

  if (params.ledgerEntryId !== undefined) {
    values.push(params.ledgerEntryId);
    filter = `WHERE ledger_entry_id = $${values.length}`;
  }

  values.push(params.limit);

  const result = await pool.query<LedgerChainReorgEvent>(
    `SELECT *
     FROM treasury_chain_reorg_events
     ${filter}
     ORDER BY detected_at DESC, id DESC
     LIMIT $${values.length}`,
    values,
  );

  return result.rows;
}

/**
 * The control summary behind the reorganization drill: how much of the ledger
 * is provably canonical at this moment, and how much is revoked or unproven.
 */
export async function countLedgerEntriesByCanonicality(): Promise<ChainCanonicalityCounts> {
  const result = await pool.query<{ canonicality_state: string; count: string }>(
    `SELECT canonicality_state, COUNT(*)::text AS count
     FROM treasury_ledger_entries
     GROUP BY canonicality_state`,
  );

  const counts: ChainCanonicalityCounts = { canonical: 0, orphaned: 0, unverified: 0 };
  for (const row of result.rows) {
    const value = Number(row.count);
    if (row.canonicality_state === 'CANONICAL') {
      counts.canonical = value;
    } else if (row.canonicality_state === 'ORPHANED') {
      counts.orphaned = value;
    } else {
      counts.unverified += value;
    }
  }

  return counts;
}

/**
 * The height the last completed ingestion run proved coverage through -- the
 * lower of the finalized head and the indexer's processed height. It is the
 * stable block a reconciliation of the canonicality counts is quoted against,
 * so a reader can tell how far the numbers actually reach.
 */
export async function getIngestionStableBlock(): Promise<number | null> {
  const result = await pool.query<{ last_ingested_through_block_number: number | null }>(
    `SELECT MIN(last_ingested_through_block_number) AS last_ingested_through_block_number
     FROM treasury_ingestion_state
     WHERE last_ingested_through_block_number IS NOT NULL`,
  );

  const value = result.rows[0]?.last_ingested_through_block_number;
  return value === null || value === undefined ? null : Number(value);
}

type LockedCanonicality = { ledger_entry_id: number; canonicality_state: ChainCanonicalityState };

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

/** The same guarantee for every entry actively allocated to a sweep batch. */
export async function assertSweepBatchEntriesCanonical(
  client: PoolClient,
  sweepBatchId: number,
): Promise<void> {
  const result = await client.query<LockedCanonicality>(
    `SELECT e.id AS ledger_entry_id, e.canonicality_state
     FROM sweep_batch_entries sbe
     JOIN treasury_ledger_entries e ON e.id = sbe.ledger_entry_id
     WHERE sbe.sweep_batch_id = $1
       AND sbe.allocation_status = 'ALLOCATED'
     ORDER BY e.id
     FOR SHARE OF e`,
    [sweepBatchId],
  );
  assertLockedRowsCanonical(result.rows);
}
