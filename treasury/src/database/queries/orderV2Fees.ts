/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { OrderV2Deployment, OrderV2FeeEvent } from '../../core/orderV2Fees';
import { ORDER_V2_FEE_CURSOR } from '../../core/ingestionCursors';
import type { OrderV2EvidenceMarks, OrderV2Liability } from '../../types';
import type { PoolClient } from 'pg';
import { pool } from '../connection';
import { getIngestionWatermark } from './ingestion';
import { writeLedgerEntry } from './ledger';

type Escrow = Pick<OrderV2Deployment, 'chainId' | 'escrowAddress'>;

/** Stores the event, its ledger entries and their first state together. Returns how many entries are new. */
export async function recordOrderV2FeeEvent(
  { chainId, escrowAddress }: Escrow,
  event: OrderV2FeeEvent,
): Promise<number> {
  const { effect } = event;
  const orderKey = effect.disposition === 'SWEPT' ? null : effect.orderKey;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // An order that earned its fees in a block that is gone may have been paid out already. The same earning in
    // a new block needs a decision, not a second entry. The lock waits for an orphaning that is not committed.
    const earlier = await client.query<{ orphaned: boolean }>(
      `SELECT orphaned_at IS NOT NULL AND EXISTS (
                SELECT 1 FROM treasury_ledger_entries entry WHERE entry.order_v2_fee_event_id = event.id
              ) AS orphaned
       FROM treasury_order_v2_fee_events event
       WHERE chain_id = $1 AND escrow_address = $2 AND order_key = $3 ORDER BY id FOR UPDATE`,
      [chainId, escrowAddress, orderKey],
    );
    const orphaned = earlier.rows.some((row: { orphaned: boolean }) => row.orphaned);
    const disposition = orphaned ? 'QUARANTINED' : effect.disposition;
    const reasons = [
      ...(orphaned
        ? ['The fees of this order were booked before in a block that left the chain']
        : []),
      ...(effect.disposition === 'QUARANTINED' ? [effect.reason] : []),
    ];
    const stored = await client.query<{ id: number }>(
      `INSERT INTO treasury_order_v2_fee_events (
         chain_id, escrow_address, event_name, order_key, sweep_batch_reference, sweep_receiver, amount_raw,
         disposition, quarantine_reason, tx_hash, log_index, log_identity_hash, block_number, block_hash, occurred_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (chain_id, escrow_address, tx_hash, log_index) WHERE orphaned_at IS NULL DO NOTHING
       RETURNING id`,
      [
        chainId,
        escrowAddress,
        event.eventName,
        orderKey,
        effect.disposition === 'SWEPT' ? effect.batchReference : null,
        effect.disposition === 'SWEPT' ? effect.receiver : null,
        event.amountRaw,
        disposition,
        reasons.join('. ') || null,
        event.txHash,
        event.logIndex,
        event.logIdentityHash,
        event.blockNumber,
        event.blockHash,
        event.occurredAt,
      ],
    );
    const feeEventId = stored.rows[0]?.id;
    let inserted = 0;
    if (feeEventId === undefined) {
      const same = await client.query(
        `SELECT 1 FROM treasury_order_v2_fee_events
         WHERE chain_id = $1 AND escrow_address = $2 AND tx_hash = $3 AND log_index = $4
           AND log_identity_hash = $5 AND block_hash = $6 AND orphaned_at IS NULL`,
        [
          chainId,
          escrowAddress,
          event.txHash,
          event.logIndex,
          event.logIdentityHash,
          event.blockHash,
        ],
      );
      if (same.rows.length !== 1)
        throw new Error('A recorded order escrow V2 fee event has changed on the chain');
    } else if (disposition === 'BOOKED' && effect.disposition === 'BOOKED') {
      for (const component of effect.components) {
        const { initialStateCreated } = await writeLedgerEntry(client, {
          entryKey: `order_v2:${feeEventId}:${component.componentType.toLowerCase()}`,
          // The full order key. A version 1 trade id is a short decimal number, so the two never meet.
          tradeId: effect.orderKey,
          txHash: event.txHash,
          blockNumber: event.blockNumber,
          blockHash: event.blockHash,
          logIndex: event.logIndex,
          logAddress: escrowAddress,
          logIdentityHash: event.logIdentityHash,
          eventName: event.eventName,
          componentType: component.componentType,
          amountRaw: component.amountRaw,
          sourceTimestamp: event.occurredAt,
          metadata: { ...component.metadata, chainId: String(chainId), protocol: 'order_v2' },
          orderV2FeeEventId: feeEventId,
        });
        if (initialStateCreated) inserted += 1;
      }
    }
    await client.query('COMMIT');
    return inserted;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** The last recorded event that Treasury still believes, with the identity that the chain must confirm. */
export async function findNewestOrderV2FeeEvent({ chainId, escrowAddress }: Escrow): Promise<{
  id: number;
  txHash: string;
  blockNumber: number;
  blockHash: string;
  logIndex: number;
  logAddress: string;
  logIdentityHash: string;
} | null> {
  const result = await pool.query(
    `SELECT id, tx_hash AS "txHash", block_number AS "blockNumber", block_hash AS "blockHash",
            log_index AS "logIndex", escrow_address AS "logAddress", log_identity_hash AS "logIdentityHash"
     FROM treasury_order_v2_fee_events
     WHERE chain_id = $1 AND escrow_address = $2 AND orphaned_at IS NULL
     ORDER BY block_number DESC, log_index DESC LIMIT 1`,
    [chainId, escrowAddress],
  );
  return result.rows[0] ?? null;
}

/** Where a run starts, and how many fees had left the chain by then. */
export interface OrderV2Cursor {
  blockNumber: number;
  orphanedFees: number;
}

const COUNT_ORPHANED =
  'SELECT count(*)::int AS count FROM treasury_order_v2_fee_events WHERE orphaned_at IS NOT NULL';

export async function readOrderV2Cursor(cursorName: string): Promise<OrderV2Cursor> {
  // Counted first. An orphaning between the two reads then stops the run, which is safe.
  const orphaned = await pool.query<{ count: number }>(COUNT_ORPHANED);
  return {
    orphanedFees: orphaned.rows[0].count,
    blockNumber: await getIngestionWatermark(cursorName),
  };
}

/**
 * Saves how far a run came, unless a fee was orphaned since it started: that fee must be read again, and the run
 * may have passed it. An orphaning writes the cursor as its last step, so it and this function wait for each other.
 */
export async function advanceOrderV2Cursor(
  cursorName: string,
  started: OrderV2Cursor,
  nextBlockNumber: number,
  lastIngestedThroughBlockNumber: number | null,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cursor = await client.query<{ next_block_number: number }>(
      'SELECT next_block_number FROM treasury_ingestion_state WHERE cursor_name = $1 FOR UPDATE',
      [cursorName],
    );
    const orphaned = await client.query<{ count: number }>(COUNT_ORPHANED);
    if (
      cursor.rows[0]?.next_block_number !== started.blockNumber ||
      orphaned.rows[0].count !== started.orphanedFees
    )
      throw new Error(
        'Order escrow V2 blocks must be read again, because the chain or the cursor changed',
      );
    await client.query(
      `UPDATE treasury_ingestion_state
       SET next_block_number = $2,
           last_ingested_through_block_number = COALESCE($3, last_ingested_through_block_number),
           updated_at = NOW()
       WHERE cursor_name = $1`,
      [cursorName, nextBlockNumber, lastIngestedThroughBlockNumber],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * What the evidence of a period stood on. These numbers only grow, except for the cursor, which goes back when blocks
 * must be read again. A cursor that went back can come forward again, so the cursor alone does not show a change.
 */
export async function readOrderV2EvidenceMarks(
  endsAt: Date,
  db: Pick<PoolClient, 'query'> = pool,
): Promise<OrderV2EvidenceMarks> {
  const result = await db.query<OrderV2EvidenceMarks>(
    `SELECT COALESCE((SELECT next_block_number FROM treasury_ingestion_state WHERE cursor_name = $2), 0)::int
              AS next_block,
            count(DISTINCT event.id)::int AS events,
            count(DISTINCT event.id) FILTER (WHERE event.orphaned_at IS NOT NULL)::int AS orphaned_events,
            count(d.resolution_id)::int AS decisions
     FROM treasury_order_v2_fee_events event
     LEFT JOIN treasury_order_v2_resolutions r ON r.order_v2_fee_event_id = event.id
     LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id
     WHERE event.occurred_at <= $1`,
    [endsAt, ORDER_V2_FEE_CURSOR],
  );
  return result.rows[0];
}

/** Recorded fees that were not swept yet. A quarantined fee counts, because the escrow holds it as well. */
export async function sumOrderV2OutstandingFees(
  { chainId, escrowAddress }: Escrow,
  throughBlock: number,
): Promise<bigint> {
  const result = await pool.query<{ outstanding: string }>(
    `SELECT COALESCE(SUM(CASE WHEN disposition = 'SWEPT' THEN -amount_raw::numeric ELSE amount_raw::numeric END), 0)::text
       AS outstanding
     FROM treasury_order_v2_fee_events
     WHERE chain_id = $1 AND escrow_address = $2 AND block_number <= $3 AND orphaned_at IS NULL`,
    [chainId, escrowAddress, throughBlock],
  );
  return BigInt(result.rows[0].outstanding);
}

export async function hasOrderV2FeeEvents(): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM treasury_order_v2_fee_events LIMIT 1');
  return result.rows.length > 0;
}

/**
 * What Treasury is owed by the order escrow V2 over a period: opening + accruals - reversals - withdrawals =
 * closing. An event that left the chain stays in the period that recorded it and is reversed in the period that
 * found out. When the chain brings it back in another block, it counts from the moment it was recorded again. So a
 * closed period never changes. A moment that ends one period and starts the next belongs to the first.
 */
export async function readOrderV2Liability(
  startsAt: Date,
  endsAt: Date,
): Promise<OrderV2Liability> {
  const result = await pool.query<OrderV2Liability>(
    `WITH recorded AS (
       SELECT event.disposition, event.amount_raw::numeric AS amount, event.orphaned_at,
              CASE WHEN EXISTS (
                SELECT 1 FROM treasury_order_v2_fee_events earlier
                WHERE earlier.chain_id = event.chain_id AND earlier.escrow_address = event.escrow_address
                  AND earlier.id < event.id AND earlier.orphaned_at IS NOT NULL
                  AND (earlier.order_key = event.order_key
                    OR earlier.sweep_batch_reference = event.sweep_batch_reference)
              ) THEN GREATEST(event.occurred_at, event.created_at) ELSE event.occurred_at END AS counted_at
       FROM treasury_order_v2_fee_events event
     ), start AS (
       SELECT EXISTS (SELECT 1 FROM accounting_periods WHERE ends_at = $1) AS belongs_to_previous
     ), events AS (
       SELECT disposition, amount, orphaned_at,
              CASE WHEN disposition = 'SWEPT' THEN -amount ELSE amount END AS owed,
              counted_at < $1 OR (counted_at = $1 AND belongs_to_previous) AS counted_before
       FROM recorded, start
       WHERE counted_at <= $2
         AND (orphaned_at IS NULL OR orphaned_at > $1 OR (orphaned_at = $1 AND NOT belongs_to_previous))
     ), totals AS (
       SELECT COALESCE(SUM(owed) FILTER (WHERE counted_before), 0) AS opening,
              COALESCE(SUM(amount) FILTER (WHERE NOT counted_before AND disposition <> 'SWEPT'), 0) AS accruals,
              COALESCE(SUM(owed) FILTER (WHERE orphaned_at <= $2), 0) AS reversals,
              COALESCE(SUM(amount) FILTER (WHERE NOT counted_before AND disposition = 'SWEPT'), 0) AS withdrawals
       FROM events
     )
     SELECT opening::text AS opening_raw, accruals::text AS accruals_raw, reversals::text AS reversals_raw,
            withdrawals::text AS withdrawals_raw,
            (opening + accruals - reversals - withdrawals)::text AS closing_raw
     FROM totals`,
    [startsAt, endsAt],
  );
  return result.rows[0];
}

export interface QuarantinedOrderV2Fee {
  id: number;
  order_key: string;
  amount_raw: string;
  quarantine_reason: string;
  tx_hash: string;
}

export async function listQuarantinedOrderV2Fees(endsAt: Date): Promise<QuarantinedOrderV2Fee[]> {
  const result = await pool.query<QuarantinedOrderV2Fee>(
    `SELECT id, order_key, amount_raw, tx_hash,
            COALESCE(quarantine_reason, 'The entries of this fee were reversed by an approved resolution')
              AS quarantine_reason
     FROM treasury_order_v2_fee_events
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = id AND fee.standing = 'QUARANTINED'
     WHERE occurred_at <= $1
     ORDER BY id`,
    [endsAt],
  );
  return result.rows;
}

export interface OrderV2Sweep {
  id: number;
  sweep_batch_reference: string;
  sweep_receiver: string;
  amount_raw: string;
  tx_hash: string;
  block_number: number;
  occurred_at: Date;
}

const SWEEP_COLUMNS = `id, sweep_batch_reference, sweep_receiver, amount_raw, tx_hash, block_number, occurred_at`;

/** The sweep as Treasury read it from the finalized chain. */
export async function findOrderV2Sweep(
  batchReference: string,
  txHash: string,
): Promise<(OrderV2Sweep & { held: boolean }) | null> {
  const result = await pool.query<OrderV2Sweep & { held: boolean }>(
    `SELECT ${SWEEP_COLUMNS}, fee.held FROM treasury_order_v2_fee_events
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = id
     WHERE disposition = 'SWEPT' AND orphaned_at IS NULL AND sweep_batch_reference = $1 AND tx_hash = $2`,
    [batchReference, txHash],
  );
  return result.rows[0] ?? null;
}

/** Fees that left the escrow without a batch of Treasury that says why. */
export async function listUnmatchedOrderV2Sweeps(endsAt: Date): Promise<OrderV2Sweep[]> {
  const result = await pool.query<OrderV2Sweep>(
    `SELECT ${SWEEP_COLUMNS} FROM treasury_order_v2_fee_events
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = id AND fee.standing = 'UNMATCHED'
     WHERE occurred_at <= $1
     ORDER BY id`,
    [endsAt],
  );
  return result.rows;
}
