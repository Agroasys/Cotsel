/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { OrderV2Deployment, OrderV2FeeEvent } from '../../core/orderV2Fees';
import { pool } from '../connection';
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
    // a new block needs a decision, not a second entry.
    const orphaned =
      orderKey !== null &&
      (
        await client.query(
          `SELECT 1 FROM treasury_order_v2_fee_events
           WHERE chain_id = $1 AND escrow_address = $2 AND order_key = $3 AND orphaned_at IS NOT NULL LIMIT 1`,
          [chainId, escrowAddress, orderKey],
        )
      ).rows.length > 0;
    const disposition = orphaned ? 'QUARANTINED' : effect.disposition;
    const reason = orphaned
      ? 'The fees of this order were recorded before in a block that left the chain'
      : effect.disposition === 'QUARANTINED'
        ? effect.reason
        : null;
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
        reason,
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

export interface QuarantinedOrderV2Fee {
  id: number;
  order_key: string;
  amount_raw: string;
  quarantine_reason: string;
  tx_hash: string;
}

export async function listQuarantinedOrderV2Fees(endsAt: Date): Promise<QuarantinedOrderV2Fee[]> {
  const result = await pool.query<QuarantinedOrderV2Fee>(
    `SELECT id, order_key, amount_raw, quarantine_reason, tx_hash
     FROM treasury_order_v2_fee_events
     WHERE disposition = 'QUARANTINED' AND orphaned_at IS NULL AND occurred_at <= $1
     ORDER BY id`,
    [endsAt],
  );
  return result.rows;
}
