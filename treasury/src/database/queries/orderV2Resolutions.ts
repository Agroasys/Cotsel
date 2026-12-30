/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Proposed and decided resolutions of order escrow V2 fee events. The views of migration 013 say where an event
 * stands; nothing here decides that a second time.
 */
import { CallerSafeError } from '@agroasys/shared-http';
import type { PoolClient } from 'pg';
import { isSameActor } from '../../core/accountingPolicy';
import { TreasuryConcurrentTransitionError } from '../../core/transitionConcurrency';
import type { OrderV2FeeComponent } from '../../core/orderV2Fees';
import {
  allowsResolution,
  type OrderV2FeeEventRecord,
  type OrderV2Resolution,
  type OrderV2ResolutionAction,
  type OrderV2ResolutionFinding,
  type SweepEvidence,
} from '../../core/orderV2ResolutionPolicy';
import { canTransition } from '../../core/payout';
import type { PayoutState, SweepBatch } from '../../types';
import { pool } from '../connection';
import { writeLedgerEntry } from './ledger';

type Queryable = Pick<typeof pool, 'query'>;

const EVENT_COLUMNS = `event.id, event.chain_id::text, event.escrow_address, event.event_name, event.order_key,
  event.sweep_batch_reference, event.sweep_receiver, event.amount_raw, event.disposition, event.quarantine_reason,
  event.tx_hash, event.log_index, event.log_identity_hash, event.block_number, event.block_hash, event.occurred_at,
  event.orphaned_at, fee.standing, fee.held`;
const RESOLUTION_COLUMNS = `r.id, r.order_v2_fee_event_id, r.action, r.finding, r.components, r.sweep_evidence,
  r.entry_ids, r.reason, r.evidence_reference, r.proposed_by, r.created_at, d.decision, d.decided_by, d.note, d.decided_at`;

export async function findOrderV2FeeEvent(
  id: number,
  queryable: Queryable = pool,
): Promise<OrderV2FeeEventRecord | null> {
  const result = await queryable.query<OrderV2FeeEventRecord>(
    `SELECT ${EVENT_COLUMNS} FROM treasury_order_v2_fee_events event
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = event.id WHERE event.id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

export async function findOrderV2Resolution(
  id: number,
  queryable: Queryable = pool,
): Promise<OrderV2Resolution | null> {
  const result = await queryable.query<OrderV2Resolution>(
    `SELECT ${RESOLUTION_COLUMNS} FROM treasury_order_v2_resolutions r
     LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id WHERE r.id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

/** A withdrawal that Treasury executed a batch with, and that is not on the chain where the batch says it is. */
const LOST_SWEEP = `event.disposition = 'SWEPT' AND event.orphaned_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM treasury_claim_events claim
    WHERE claim.source_event_id = 'order_v2:' || event.id AND claim.matched_sweep_batch_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM treasury_order_v2_fee_events present
        JOIN treasury_order_v2_fee_standing now_at ON now_at.fee_event_id = present.id AND now_at.standing = 'MATCHED'
        WHERE present.tx_hash = claim.tx_hash AND present.sweep_batch_reference = event.sweep_batch_reference))`;
/** A fee that a batch or a payout partner used, whose block left the chain, and that no approved entry replaces. */
const LOST_FEE = `event.disposition <> 'SWEPT' AND event.orphaned_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM treasury_order_v2_used_entries used
    JOIN treasury_ledger_entries entry ON entry.id = used.ledger_entry_id
    WHERE entry.order_v2_fee_event_id = event.id AND entry.reversed_by_resolution_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM treasury_order_v2_entry_successors s WHERE s.ledger_entry_id = entry.id))`;

/** Every event that needs a person, with all that was proposed and decided about it. */
export async function listOrderV2Exceptions(page: {
  limit: number;
  offset: number;
}): Promise<Array<OrderV2FeeEventRecord & { resolutions: OrderV2Resolution[] }>> {
  const events = await pool.query<OrderV2FeeEventRecord>(
    `SELECT ${EVENT_COLUMNS} FROM treasury_order_v2_fee_events event
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = event.id
     WHERE fee.standing IN ('QUARANTINED', 'UNMATCHED') OR fee.held
        OR (${LOST_SWEEP}) OR (${LOST_FEE})
     ORDER BY event.id LIMIT $1 OFFSET $2`,
    [page.limit, page.offset],
  );
  const history = await pool.query<OrderV2Resolution>(
    `SELECT ${RESOLUTION_COLUMNS} FROM treasury_order_v2_resolutions r
     LEFT JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id
     WHERE r.order_v2_fee_event_id = ANY($1) ORDER BY r.id`,
    [events.rows.map(({ id }: OrderV2FeeEventRecord) => id)],
  );
  return events.rows.map((event: OrderV2FeeEventRecord) => ({
    ...event,
    resolutions: history.rows.filter(
      ({ order_v2_fee_event_id }: OrderV2Resolution) => order_v2_fee_event_id === event.id,
    ),
  }));
}

export interface OrderV2ChainLoss {
  id: number;
  problem: 'LOST_SWEEP' | 'LOST_FEE' | 'HELD';
  order_key: string | null;
  amount_raw: string;
  tx_hash: string;
}

/** What blocks a close beyond quarantined fees and unmatched sweeps. */
export async function listOrderV2ChainLosses(
  endsAt: Date,
  db: Pick<PoolClient, 'query'> = pool,
): Promise<OrderV2ChainLoss[]> {
  const result = await db.query<OrderV2ChainLoss>(
    `SELECT * FROM (
       SELECT event.id, event.order_key, event.amount_raw, event.tx_hash,
              CASE WHEN ${LOST_SWEEP} THEN 'LOST_SWEEP' WHEN ${LOST_FEE} THEN 'LOST_FEE'
                   WHEN fee.held THEN 'HELD' END AS problem
       FROM treasury_order_v2_fee_events event
       JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = event.id
       WHERE event.occurred_at <= $1
     ) found WHERE problem IS NOT NULL ORDER BY id`,
    [endsAt],
  );
  return result.rows;
}

/** Undecided or approved findings that the authority which both versions share is compromised. */
export async function listSharedAuthorityFindings(): Promise<
  Array<{ resolution_id: number; fee_event_id: number }>
> {
  const result = await pool.query<{ resolution_id: number; fee_event_id: number }>(
    'SELECT resolution_id, fee_event_id FROM treasury_shared_authority_findings ORDER BY resolution_id',
  );
  return result.rows;
}

/**
 * Entries that would count one fee twice in a period report: those that were reversed or left the chain without
 * being used, and those that replace an entry which was used.
 */
export async function listOrderV2EntriesNotCounted(): Promise<Set<number>> {
  const result = await pool.query<{ id: number }>(
    `SELECT entry.id FROM treasury_ledger_entries entry
     WHERE entry.order_v2_fee_event_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM treasury_order_v2_used_entries used WHERE used.ledger_entry_id = entry.id)
       AND (entry.reversed_by_resolution_id IS NOT NULL OR entry.canonicality_state = 'ORPHANED' OR EXISTS (
         SELECT 1 FROM treasury_order_v2_entry_successors s
         JOIN treasury_order_v2_used_entries used ON used.ledger_entry_id = s.ledger_entry_id
         WHERE s.successor_id = entry.id))`,
  );
  return new Set(result.rows.map(({ id }: { id: number }) => id));
}

/** The entries whose proof on the chain now stands for the given ones. */
export async function listStandingEntryIds(
  ledgerEntryIds: number[],
  queryable: Queryable = pool,
): Promise<number[]> {
  const result = await queryable.query<{ id: number }>(
    `SELECT COALESCE(s.successor_id, entry.id) AS id FROM treasury_ledger_entries entry
     LEFT JOIN treasury_order_v2_entry_successors s ON s.ledger_entry_id = entry.id
     WHERE entry.id = ANY($1) ORDER BY entry.id`,
    [ledgerEntryIds],
  );
  return result.rows.map(({ id }: { id: number }) => id);
}

export async function listHeldOrderV2Entries(ledgerEntryIds: number[]): Promise<Set<number>> {
  const result = await pool.query<{ id: number }>(
    'SELECT ledger_entry_id AS id FROM treasury_order_v2_held_entries WHERE ledger_entry_id = ANY($1)',
    [ledgerEntryIds],
  );
  return new Set(result.rows.map(({ id }: { id: number }) => id));
}

/** Whether custody holds this batch. The answer stays true until the transaction of the caller ends. */
export async function isSweepBatchHeld(client: PoolClient, batchId: number): Promise<boolean> {
  const result = await client.query<{ held: boolean }>(
    'SELECT treasury_sweep_batch_held($1) AS held',
    [batchId],
  );
  return result.rows[0].held;
}

/** The batch that this same signed withdrawal executed, when the block that it was matched in left the chain. */
export async function findBatchOfMovedSweep(
  feeEventId: number,
): Promise<{ id: number; approved_at: Date | null } | null> {
  const result = await pool.query<{ id: number; approved_at: Date | null }>(
    `SELECT batch.id, batch.approved_at
     FROM treasury_order_v2_fee_events present
     JOIN treasury_claim_events claim ON claim.tx_hash = present.tx_hash
     JOIN treasury_order_v2_fee_events gone
       ON claim.source_event_id = 'order_v2:' || gone.id AND gone.orphaned_at IS NOT NULL
     JOIN sweep_batches batch ON batch.id = claim.matched_sweep_batch_id
     WHERE present.id = $1 AND present.disposition = 'SWEPT' AND present.orphaned_at IS NULL
       AND gone.chain_id = present.chain_id AND gone.escrow_address = present.escrow_address
       AND gone.sweep_batch_reference = present.sweep_batch_reference
       AND LOWER(claim.payout_receiver) = present.sweep_receiver AND claim.amount_raw = present.amount_raw`,
    [feeEventId],
  );
  return result.rows[0] ?? null;
}

/**
 * The batch as its later steps must compare it: with the block that an approved resolution confirmed, when the block
 * of the original match left the chain. The stored batch and claim are not touched.
 */
export async function withSweepRebinding<T extends SweepBatch>(
  batch: T,
  queryable: Queryable = pool,
): Promise<T> {
  const result = await queryable.query<{ sweep_evidence: SweepEvidence }>(
    `SELECT r.sweep_evidence
     FROM treasury_claim_events claim
     JOIN treasury_order_v2_fee_events present ON present.tx_hash = claim.tx_hash AND present.orphaned_at IS NULL
     JOIN treasury_order_v2_resolutions r ON r.order_v2_fee_event_id = present.id AND r.action = 'REBIND_SWEEP'
     JOIN treasury_order_v2_resolution_decisions d ON d.resolution_id = r.id AND d.decision = 'APPROVED'
     WHERE claim.matched_sweep_batch_id = $1`,
    [batch.id],
  );
  const evidence = result.rows[0]?.sweep_evidence;
  if (!evidence) return batch;
  return {
    ...batch,
    matched_sweep_block_number: evidence.blockNumber,
    metadata: {
      ...batch.metadata,
      settlementFinalizedEvidence: evidence,
      exactSweepPreparation: {
        ...(batch.metadata.exactSweepPreparation as Record<string, unknown> | undefined),
        blockHash: evidence.blockHash,
      },
    },
  };
}

export interface OrderV2ResolutionProposal {
  feeEventId: number;
  action: OrderV2ResolutionAction;
  finding: OrderV2ResolutionFinding | null;
  components: OrderV2FeeComponent[] | null;
  sweepEvidence: SweepEvidence | null;
  reason: string;
  evidenceReference: string;
  actor: string;
}

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Entries first, then events: the same order as an orphaning and an allocation. */
async function lockFeeEvent(client: PoolClient, id: number): Promise<OrderV2FeeEventRecord> {
  await client.query(
    'SELECT id FROM treasury_ledger_entries WHERE order_v2_fee_event_id = $1 ORDER BY id FOR UPDATE',
    [id],
  );
  // All events of the order or withdrawal, because a hold on one of them holds the others.
  await client.query(
    `SELECT event.id FROM treasury_order_v2_fee_events event, treasury_order_v2_fee_events subject
     WHERE subject.id = $1 AND event.chain_id = subject.chain_id AND event.escrow_address = subject.escrow_address
       AND (event.order_key = subject.order_key OR event.sweep_batch_reference = subject.sweep_batch_reference)
     ORDER BY event.id FOR UPDATE OF event`,
    [id],
  );
  const event = await findOrderV2FeeEvent(id, client);
  if (!event) throw new CallerSafeError('Order escrow V2 fee event not found');
  return event;
}

export function insertOrderV2Resolution(
  proposal: OrderV2ResolutionProposal,
): Promise<OrderV2Resolution> {
  return inTransaction(async (client) => {
    const refusal = allowsResolution(await lockFeeEvent(client, proposal.feeEventId), proposal);
    if (refusal) throw new CallerSafeError(refusal);
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO treasury_order_v2_resolutions
         (order_v2_fee_event_id, action, finding, components, sweep_evidence, reason, evidence_reference, proposed_by,
          entry_ids)
       VALUES ($1, $2::text, $3, $4::jsonb, $5::jsonb, $6, $7, $8, CASE WHEN $2::text = 'REVERSE' THEN ARRAY(
         SELECT id FROM treasury_ledger_entries
         WHERE order_v2_fee_event_id = $1 AND reversed_by_resolution_id IS NULL ORDER BY id) END) RETURNING id`,
      [
        proposal.feeEventId,
        proposal.action,
        proposal.finding,
        proposal.components && JSON.stringify(proposal.components),
        proposal.sweepEvidence && JSON.stringify(proposal.sweepEvidence),
        proposal.reason,
        proposal.evidenceReference,
        proposal.actor,
      ],
    );
    return (await findOrderV2Resolution(inserted.rows[0].id, client))!;
  });
}

/** Records the decision and, when it is an approval, what it does to the books. Both happen or neither does. */
export function decideOrderV2Resolution(data: {
  resolutionId: number;
  decision: 'APPROVED' | 'REJECTED';
  actor: string;
  note: string | null;
}): Promise<OrderV2Resolution> {
  return inTransaction(async (client) => {
    const found = await findOrderV2Resolution(data.resolutionId, client);
    if (!found) throw new CallerSafeError('Resolution not found');
    const event = await lockFeeEvent(client, found.order_v2_fee_event_id);
    // Read again: another decision can have been committed while this one waited for the lock.
    const resolution = (await findOrderV2Resolution(data.resolutionId, client))!;
    if (resolution.decision)
      throw new TreasuryConcurrentTransitionError('This resolution was decided before');
    if (isSameActor(resolution.proposed_by, data.actor))
      throw new CallerSafeError('A resolution is decided by a different person than its proposer');
    if (data.decision === 'APPROVED') {
      const refusal = allowsResolution(event, resolution);
      if (refusal) throw new CallerSafeError(refusal);
    }
    await client.query(
      `INSERT INTO treasury_order_v2_resolution_decisions (resolution_id, decision, decided_by, note)
       VALUES ($1, $2, $3, $4)`,
      [resolution.id, data.decision, data.actor, data.note],
    );
    if (data.decision === 'APPROVED') {
      if (resolution.components) await bookEntries(client, event, resolution, data.actor);
      if (resolution.action === 'REVERSE')
        await reverseEntries(client, event, resolution, data.actor);
    }
    return (await findOrderV2Resolution(resolution.id, client))!;
  });
}

async function bookEntries(
  client: PoolClient,
  event: OrderV2FeeEventRecord,
  { id, components }: OrderV2Resolution,
  actor: string,
): Promise<void> {
  for (const component of components ?? [])
    await writeLedgerEntry(client, {
      entryKey: `order_v2:${event.id}:r${id}:${component.componentType.toLowerCase()}`,
      tradeId: event.order_key!,
      txHash: event.tx_hash,
      blockNumber: event.block_number,
      blockHash: event.block_hash,
      logIndex: event.log_index,
      logAddress: event.escrow_address,
      logIdentityHash: event.log_identity_hash,
      eventName: event.event_name,
      componentType: component.componentType,
      amountRaw: component.amountRaw,
      sourceTimestamp: event.occurred_at,
      metadata: {
        ...component.metadata,
        chainId: event.chain_id,
        protocol: 'order_v2',
        resolutionId: id,
      },
      orderV2FeeEventId: event.id,
      initialStateNote: `Booked by approved resolution ${id}`,
      initialStateActor: actor,
    });
}

async function reverseEntries(
  client: PoolClient,
  event: OrderV2FeeEventRecord,
  { id, entry_ids: proposed }: OrderV2Resolution,
  actor: string,
): Promise<void> {
  const entries = await client.query<{ id: number; state: PayoutState | null; used: boolean }>(
    `SELECT entry.id,
            (SELECT p.state FROM payout_lifecycle_events p WHERE p.ledger_entry_id = entry.id
             ORDER BY p.created_at DESC, p.id DESC LIMIT 1) AS state,
            EXISTS (SELECT 1 FROM treasury_order_v2_used_entries u WHERE u.ledger_entry_id = entry.id) AS used
     FROM treasury_ledger_entries entry
     WHERE entry.order_v2_fee_event_id = $1 AND entry.reversed_by_resolution_id IS NULL ORDER BY entry.id`,
    [event.id],
  );
  if (String(entries.rows.map((entry: { id: number }) => entry.id)) !== String(proposed))
    throw new CallerSafeError('These are no longer the entries that the reversal was proposed for');
  if (entries.rows.some((entry: { used: boolean }) => entry.used))
    throw new CallerSafeError(
      'A fee that a sweep batch or a payout partner has cannot be reversed',
    );
  for (const entry of entries.rows) {
    // A payout that was cancelled before stays as it is. The reversal still takes the entry out of the books.
    const cancelled = entry.state === 'CANCELLED';
    if (!cancelled && !canTransition(entry.state, 'CANCELLED'))
      throw new CallerSafeError('The payout of this fee can no longer be cancelled');
    await client.query(
      'UPDATE treasury_ledger_entries SET reversed_by_resolution_id = $2 WHERE id = $1',
      [entry.id, id],
    );
    if (!cancelled)
      await client.query(
        `INSERT INTO payout_lifecycle_events (ledger_entry_id, state, note, actor) VALUES ($1, 'CANCELLED', $2, $3)`,
        [entry.id, `Reversed by approved resolution ${id}`, actor],
      );
  }
}
