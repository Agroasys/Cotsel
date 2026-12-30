/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { CallerSafeError } from '@agroasys/shared-http';
import type { PoolClient } from 'pg';
import {
  accountingPeriodActorRole,
  assertAccountingPeriodRoleSeparation,
  assertAccountingPeriodTransition,
} from '../../core/accountingPolicy';
import type { SettlementScope } from '../../core/settlementScope';
import { assertTransitionApplied } from '../../core/transitionConcurrency';
import type {
  AccountingPeriod,
  AccountingPeriodStatus,
  TreasuryAccountingPeriodClosePacket,
} from '../../types';
import { pool } from '../connection';
import { readOrderV2EvidenceMarks } from './orderV2Fees';
import { listOrderV2ChainLosses } from './orderV2Resolutions';
import { listTransitionActors, recordTransitionActor } from './transitionActors';

export async function createAccountingPeriod(data: {
  periodKey: string;
  startsAt: Date;
  endsAt: Date;
  createdBy: string;
  metadata?: Record<string, unknown>;
}): Promise<AccountingPeriod> {
  const result = await pool.query<AccountingPeriod>(
    `INSERT INTO accounting_periods (
        period_key,
        starts_at,
        ends_at,
        status,
        created_by,
        metadata,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
      RETURNING *`,
    [
      data.periodKey,
      data.startsAt,
      data.endsAt,
      'OPEN',
      data.createdBy,
      JSON.stringify(data.metadata ?? {}),
    ],
  );

  return result.rows[0];
}

export async function listAccountingPeriods(params: {
  status?: AccountingPeriodStatus;
  limit: number;
  offset: number;
}): Promise<AccountingPeriod[]> {
  const values: Array<string | number> = [];
  const filters: string[] = [];

  if (params.status) {
    values.push(params.status);
    filters.push(`status = $${values.length}`);
  }

  values.push(params.limit);
  const limitParam = `$${values.length}`;
  values.push(params.offset);
  const offsetParam = `$${values.length}`;
  const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

  const result = await pool.query<AccountingPeriod>(
    `SELECT *
     FROM accounting_periods
     ${whereClause}
     ORDER BY starts_at DESC, id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    values,
  );

  return result.rows;
}

export async function getAccountingPeriodById(id: number): Promise<AccountingPeriod | null> {
  const result = await pool.query<AccountingPeriod>(
    `SELECT *
     FROM accounting_periods
     WHERE id = $1`,
    [id],
  );

  return result.rows[0] || null;
}

export async function updateAccountingPeriodStatus(data: {
  periodId: number;
  status: AccountingPeriodStatus;
  actor: string;
  closeReason?: string | null;
  metadata?: Record<string, unknown>;
  /** For a close: the evidence that allowed it, kept with the result. */
  closePacket?: TreasuryAccountingPeriodClosePacket;
}): Promise<AccountingPeriod> {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Closing a period freezes a financial result, so the read that authorises
    // it and the write that performs it must see the same row. Without the lock
    // two racing closes both read PENDING_CLOSE and the second silently
    // overwrote the first close actor.
    const existingResult = await client.query<AccountingPeriod>(
      `SELECT *
       FROM accounting_periods
       WHERE id = $1
       FOR UPDATE`,
      [data.periodId],
    );
    const existing = existingResult.rows[0];

    if (!existing) {
      throw new CallerSafeError('Accounting period not found');
    }

    const transitionChain = await listTransitionActors(client, 'ACCOUNTING_PERIOD', data.periodId);

    assertAccountingPeriodTransition(existing.status, data.status);
    assertAccountingPeriodRoleSeparation({
      nextStatus: data.status,
      actor: data.actor,
      createdBy: existing.created_by,
      transitionChain,
    });

    const pendingCloseAt = data.status === 'PENDING_CLOSE' ? new Date() : existing.pending_close_at;
    const closedAt = data.status === 'CLOSED' ? new Date() : existing.closed_at;
    const closedBy = data.status === 'CLOSED' ? data.actor : existing.closed_by;

    const result = await client.query<AccountingPeriod>(
      `UPDATE accounting_periods
       SET status = $2,
           close_reason = COALESCE($3, close_reason),
           pending_close_at = $4,
           closed_at = $5,
           closed_by = $6,
           metadata = CASE
             WHEN $7::jsonb = '{}'::jsonb THEN metadata
             ELSE metadata || $7::jsonb
           END,
           updated_at = NOW()
       WHERE id = $1
         AND status = $8
       RETURNING *`,
      [
        data.periodId,
        data.status,
        data.closeReason ?? null,
        pendingCloseAt,
        closedAt,
        closedBy,
        JSON.stringify(data.metadata ?? {}),
        existing.status,
      ],
    );

    assertTransitionApplied(
      result.rowCount,
      `Accounting period ${data.periodId} changed state concurrently; retry the transition against the current state`,
    );

    const actorRole = accountingPeriodActorRole(data.status);
    if (actorRole) {
      await recordTransitionActor(client, {
        subjectType: 'ACCOUNTING_PERIOD',
        subjectId: data.periodId,
        fromStatus: existing.status,
        toStatus: data.status,
        actor: data.actor,
        actorRole,
      });
    }
    if (data.closePacket) {
      await requireNothingNewAgainstClose(client, existing.ends_at, 'ALL', data.closePacket);
      await insertClose(client, {
        periodId: data.periodId,
        scope: 'ALL',
        actor: data.actor,
        closeReason: data.closeReason ?? null,
        packet: data.closePacket,
      });
    }

    await client.query('COMMIT');
    return result.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export interface AccountingPeriodScopeClose {
  id: number;
  accounting_period_id: number;
  scope: 'V1' | 'V2' | 'ALL';
  closed_by: string;
  close_reason: string | null;
  closed_at: Date;
}

interface PeriodClose {
  periodId: number;
  scope: AccountingPeriodScopeClose['scope'];
  actor: string;
  closeReason: string | null;
  packet: TreasuryAccountingPeriodClosePacket;
}

async function insertClose(
  client: PoolClient,
  { periodId, scope, actor, closeReason, packet }: PeriodClose,
): Promise<AccountingPeriodScopeClose> {
  const closed = await client.query<AccountingPeriodScopeClose>(
    `INSERT INTO accounting_period_scope_closes
       (accounting_period_id, scope, closed_by, close_reason, close_packet)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (accounting_period_id, scope) DO NOTHING
     RETURNING id, accounting_period_id, scope, closed_by, close_reason, closed_at`,
    [periodId, scope, actor, closeReason, JSON.stringify(packet)],
  );
  if (!closed.rows[0])
    throw new CallerSafeError(`Accounting period ${periodId} is already closed for ${scope}`);
  return closed.rows[0];
}

/**
 * The packet was read before this transaction. A finding, a reversal, a lost block or a new fee that arrived since then
 * would be missed, and a close is final. Until the commit nobody can write a proposal, a decision or the cursor.
 */
async function requireNothingNewAgainstClose(
  client: PoolClient,
  endsAt: Date,
  scope: AccountingPeriodScopeClose['scope'],
  packet: TreasuryAccountingPeriodClosePacket,
): Promise<void> {
  // An orphaning locks the cursor last and an ingestion run saves it last. Neither then waits for the other tables.
  if (scope !== 'V1') await client.query('LOCK TABLE treasury_ingestion_state IN SHARE MODE');
  await client.query(
    'LOCK TABLE treasury_order_v2_resolutions, treasury_order_v2_resolution_decisions IN SHARE MODE',
  );
  const found = await client.query(
    `SELECT 1 FROM treasury_shared_authority_findings
     UNION ALL
     SELECT 1 FROM treasury_order_v2_fee_events event
     JOIN treasury_order_v2_fee_standing fee ON fee.fee_event_id = event.id
     WHERE $2 <> 'V1' AND event.occurred_at <= $1 AND fee.standing IN ('QUARANTINED', 'UNMATCHED')
     LIMIT 1`,
    [endsAt, scope],
  );
  const losses = scope === 'V1' ? [] : await listOrderV2ChainLosses(endsAt, client);
  const changed = scope !== 'V1' && (await hasOrderV2EvidenceChanged(client, endsAt, packet));
  if (found.rows[0] || losses.length > 0 || changed)
    throw new CallerSafeError(
      'Something new stops this close. Read the close packet of the period again',
    );
}

/** A cursor that went on is fine. One that went back can bring other fees into the period. */
async function hasOrderV2EvidenceChanged(
  client: PoolClient,
  endsAt: Date,
  { order_v2_marks: read }: TreasuryAccountingPeriodClosePacket,
): Promise<boolean> {
  const now = await readOrderV2EvidenceMarks(endsAt, client);
  // A packet without version 2 was complete only while Treasury had no money of it.
  if (!read) return now.events > 0;
  return (
    now.next_block < read.next_block ||
    now.events !== read.events ||
    now.orphaned_events !== read.orphaned_events ||
    now.decisions !== read.decisions
  );
}

/** The packet that allowed a close, as it was then. Null while the scope is not closed. */
export async function getStoredClosePacket(
  periodId: number,
  scope: AccountingPeriodScopeClose['scope'],
): Promise<TreasuryAccountingPeriodClosePacket | null> {
  const result = await pool.query<{ close_packet: TreasuryAccountingPeriodClosePacket }>(
    'SELECT close_packet FROM accounting_period_scope_closes WHERE accounting_period_id = $1 AND scope = $2',
    [periodId, scope],
  );
  return result.rows[0]?.close_packet ?? null;
}

/**
 * Records that one settlement version of a period is closed, with the packet that allowed it. The same rules decide
 * who may do it as for the whole period, which stays in PENDING_CLOSE until every version is ready.
 */
export async function closeAccountingPeriodScope(
  data: PeriodClose & { scope: SettlementScope },
): Promise<AccountingPeriodScopeClose> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<AccountingPeriod>(
      'SELECT * FROM accounting_periods WHERE id = $1 FOR UPDATE',
      [data.periodId],
    );
    const period = existing.rows[0];
    if (!period) throw new CallerSafeError('Accounting period not found');
    assertAccountingPeriodTransition(period.status, 'CLOSED');
    assertAccountingPeriodRoleSeparation({
      nextStatus: 'CLOSED',
      actor: data.actor,
      createdBy: period.created_by,
      transitionChain: await listTransitionActors(client, 'ACCOUNTING_PERIOD', data.periodId),
    });
    await requireNothingNewAgainstClose(client, period.ends_at, data.scope, data.packet);
    const closed = await insertClose(client, data);
    await client.query('COMMIT');
    return closed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
