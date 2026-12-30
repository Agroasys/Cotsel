/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * An open accounting period with money of both settlement versions, on the real schema.
 */
jest.mock('../../src/core/settlementProvider', () => ({
  createSettlementProvider: () => ({
    getBlock: async (number: number) => ({ timestamp: 1_800_000_000 + number }),
    destroy() {},
  }),
}));

import { Pool } from 'pg';
import type { OrderV2Review } from '../../src/core/orderV2ReconciliationGate';
import type { SettlementScope } from '../../src/core/settlementScope';
import { applyTreasuryTestEnv, provisionTreasuryDatabase } from './treasuryPostgres';

export const ESCROW = `0x${'e2'.repeat(20)}`;
export const word = (digit: string) => `0x${digit.repeat(64)}`;
export const at = (seconds: number) => new Date((1_800_000_000 + seconds) * 1000);
export const [ORDER, HIDDEN] = [word('1'), word('2')];

interface PeriodState {
  database: Pool;
  queries: typeof import('../../src/database/queries');
  config: typeof import('../../src/config').config;
  loadPacket: typeof import('../../src/core/closeReporting').loadTreasuryAccountingPeriodClosePacket;
  periodId: number;
}

/** Registers the setup of the suite that calls it. Every test starts with a new period and empty books. */
export function usePeriodBooks(databasePrefix: string) {
  const state = {} as PeriodState;
  let cleanup: () => Promise<void>;
  let connection: typeof import('../../src/database/connection');
  let counter = 0;
  const nextNumber = () => (counter += 1);

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase(databasePrefix);
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    connection = await import('../../src/database/connection');
    state.queries = await import('../../src/database/queries');
    ({ config: state.config } = await import('../../src/config'));
    ({ loadTreasuryAccountingPeriodClosePacket: state.loadPacket } =
      await import('../../src/core/closeReporting'));
    state.database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
  });
  afterAll(async () => {
    await state.database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });
  beforeEach(async () => {
    state.config.chainId = 31337;
    state.config.orderEscrowV2 = { escrowAddress: ESCROW } as never;
    await state.database
      .query(`TRUNCATE treasury_order_v2_fee_events, treasury_ledger_entries, sweep_batches,
      accounting_periods, accounting_period_scope_closes CASCADE`);
    await state.database.query(
      `INSERT INTO treasury_ingestion_state (cursor_name, next_block_number) VALUES ('order_v2_fee_events', 2001)
       ON CONFLICT (cursor_name) DO UPDATE SET next_block_number = 2001`,
    );
    state.periodId = (
      await state.queries.createAccountingPeriod({
        periodKey: `period-${nextNumber()}`,
        startsAt: at(0),
        endsAt: at(1000),
        createdBy: 'user:creator',
      })
    ).id;
  });

  const waitForLock = async () => {
    for (let waiting = 0; waiting === 0;)
      waiting = (
        await state.database.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        )
      ).rows[0].n;
  };
  const feeEvent = async (
    orderKey: string | null,
    amount: string,
    block: number,
    orphanedAt: Date | null = null,
  ) => {
    const swept = orderKey === null;
    const result = await state.database.query(
      `INSERT INTO treasury_order_v2_fee_events (chain_id, escrow_address, event_name, order_key,
         sweep_batch_reference, sweep_receiver, amount_raw, disposition, tx_hash, log_index, log_identity_hash,
         block_number, block_hash, occurred_at, orphaned_at)
       VALUES (31337, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [
        ESCROW,
        swept ? 'TreasurySwept' : 'OriginReleased',
        orderKey,
        swept ? word('b') : null,
        swept ? `0x${'a'.repeat(40)}` : null,
        amount,
        swept ? 'SWEPT' : 'BOOKED',
        word('c'),
        nextNumber(),
        'd'.repeat(64),
        block,
        word('f'),
        at(block),
        orphanedAt,
      ],
    );
    return result.rows[0].id as number;
  };
  const entry = async (tradeId: string, amount: string, block: number, feeEventId?: number) => {
    const result = await state.database.query(
      `INSERT INTO treasury_ledger_entries (entry_key, trade_id, tx_hash, block_number, event_name, component_type,
         amount_raw, source_timestamp, order_v2_fee_event_id, canonicality_state)
       VALUES ($1, $2, $3, $4, 'fee', 'PLATFORM_FEE', $5, $6, $7, 'UNVERIFIED') RETURNING id`,
      [`entry-${nextNumber()}`, tradeId, word('c'), block, amount, at(block), feeEventId ?? null],
    );
    return result.rows[0].id as number;
  };
  const bookOrder = async (key: string, amount: string, block: number) =>
    entry(key, amount, block, await feeEvent(key, amount, block));

  /** The books and the review of version 2 agree unless a case says otherwise. */
  const gate = ({
    accrued = '1004',
    reconciled = [ORDER],
    checkpoint = 2000,
    blockedReasons = [] as string[],
  } = {}) => {
    const assess = (ids: string[]) =>
      new Map(
        ids.map((tradeId) => {
          const clear = !tradeId.startsWith('0x') || reconciled.includes(tradeId);
          return [
            tradeId,
            {
              tradeId,
              status: clear ? 'CLEAR' : 'BLOCKED',
              blockedReasons: clear ? [] : ['not reconciled'],
            },
          ];
        }),
      );
    return {
      assessTrades: async (ids: string[]) => assess(ids),
      summarizeTrades: async (ids: string[]) => {
        const blocked = [...assess(ids).values()].some(({ status }) => status === 'BLOCKED');
        return {
          status: blocked ? 'BLOCKED' : 'CLEAR',
          freshness: 'FRESH',
          latestCompletedRunAt: null,
          blockedReasons: [],
        };
      },
      readOrderV2Review: async (): Promise<OrderV2Review> => ({
        runKey: 'order-run',
        manifest: {
          checkpoint: { number: checkpoint, hash: word('f') },
          checkpointAt: at(checkpoint).toISOString(),
          treasuryAccrued: accrued,
          fundingExport: { exportId: 'export', cutoff: at(checkpoint).toISOString() },
        } as never,
        completedAt: at(checkpoint),
        freshness: 'FRESH',
        staleRunningRunCount: 0,
        blockedReasons,
      }),
    } as never;
  };
  const codes = async (review = gate(), scope?: SettlementScope) =>
    (await state.loadPacket(state.periodId, review, scope)).blocking_issues.map(({ code }) => code);

  return Object.assign(state, {
    nextNumber,
    waitForLock,
    feeEvent,
    entry,
    bookOrder,
    gate,
    codes,
  });
}
