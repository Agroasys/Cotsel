/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Closing a period with money of both settlement versions, with the real schema.
 */
jest.mock('../src/core/settlementProvider', () => ({
  createSettlementProvider: () => ({
    getBlock: async (number: number) => ({ timestamp: 1_800_000_000 + number }),
    destroy() {},
  }),
}));

import { Pool } from 'pg';
import type { OrderV2Review } from '../src/core/orderV2ReconciliationGate';
import type { SettlementScope } from '../src/core/settlementScope';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;
const ESCROW = `0x${'e2'.repeat(20)}`;
const word = (digit: string) => `0x${digit.repeat(64)}`;
const at = (seconds: number) => new Date((1_800_000_000 + seconds) * 1000);
const [ORDER, HIDDEN] = [word('1'), word('2')];

describePostgres('closing a period of two settlement versions', () => {
  jest.setTimeout(120_000);
  let cleanup: () => Promise<void>;
  let database: Pool;
  let queries: typeof import('../src/database/queries');
  let connection: typeof import('../src/database/connection');
  let config: typeof import('../src/config').config;
  let loadPacket: typeof import('../src/core/closeReporting').loadTreasuryAccountingPeriodClosePacket;
  let periodId: number;
  let nextLog = 0;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_scopes');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    connection = await import('../src/database/connection');
    queries = await import('../src/database/queries');
    ({ config } = await import('../src/config'));
    ({ loadTreasuryAccountingPeriodClosePacket: loadPacket } =
      await import('../src/core/closeReporting'));
    database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
  });
  afterAll(async () => {
    await database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });
  beforeEach(async () => {
    config.chainId = 31337;
    config.orderEscrowV2 = { escrowAddress: ESCROW } as never;
    await database.query(`TRUNCATE treasury_order_v2_fee_events, treasury_ledger_entries, sweep_batches,
      accounting_periods, accounting_period_scope_closes CASCADE`);
    await database.query(
      `INSERT INTO treasury_ingestion_state (cursor_name, next_block_number) VALUES ('order_v2_fee_events', 2001)
       ON CONFLICT (cursor_name) DO UPDATE SET next_block_number = 2001`,
    );
    periodId = (
      await queries.createAccountingPeriod({
        periodKey: `period-${(nextLog += 1)}`,
        startsAt: at(0),
        endsAt: at(1000),
        createdBy: 'user:creator',
      })
    ).id;
  });

  const waitForLock = async () => {
    for (let waiting = 0; waiting === 0;)
      waiting = (
        await database.query(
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
    const result = await database.query(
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
        (nextLog += 1),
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
    const result = await database.query(
      `INSERT INTO treasury_ledger_entries (entry_key, trade_id, tx_hash, block_number, event_name, component_type,
         amount_raw, source_timestamp, order_v2_fee_event_id, canonicality_state)
       VALUES ($1, $2, $3, $4, 'fee', 'PLATFORM_FEE', $5, $6, $7, 'UNVERIFIED') RETURNING id`,
      [`entry-${(nextLog += 1)}`, tradeId, word('c'), block, amount, at(block), feeEventId ?? null],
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
    (await loadPacket(periodId, review, scope)).blocking_issues.map(({ code }) => code);

  it('is ready when both versions agree, and shows how the fees of version 2 add up', async () => {
    await bookOrder(ORDER, '1004', 500);
    await entry('7', '50', 400);
    const packet = await loadPacket(periodId, gate());
    expect(packet).toMatchObject({
      scopes: ['V1', 'V2'],
      ready_for_close: true,
      order_v2_liability: { opening_raw: '0', accruals_raw: '1004', closing_raw: '1004' },
    });
    expect(await loadPacket(periodId, gate(), 'V1')).toMatchObject({
      scopes: ['V1'],
      order_v2_liability: null,
      rollforward: { new_accruals_raw: '50' },
    });
  });

  it('names an unreconciled fee that is in no batch, and closes version 1 without it', async () => {
    await bookOrder(ORDER, '1004', 500);
    const packet = await loadPacket(periodId, gate({ reconciled: [] }));
    expect(packet.ready_for_close).toBe(false);
    expect(packet.blocking_issues).toContainEqual(
      expect.objectContaining({ code: 'RECONCILIATION_BLOCKED', trade_id: ORDER }),
    );
    expect(await codes(gate({ reconciled: [] }), 'V1')).toEqual([]);
  });

  it('refuses a fee that the escrow holds and Treasury never recorded', async () => {
    await bookOrder(ORDER, '904', 500);
    expect(await codes()).toEqual(['ORDER_V2_FEES_DIFFER']);
  });

  it('is not held by an order of the next period', async () => {
    await bookOrder(ORDER, '1004', 500);
    await bookOrder(HIDDEN, '6', 1500);
    expect(await codes(gate({ accrued: '1010' }))).toEqual([]);
  });

  it.each([
    ['no usable run', { blockedReasons: ['stale'] }, 'ORDER_V2_REVIEW_UNAVAILABLE'],
    ['a run from before the end', { checkpoint: 900 }, 'ORDER_V2_REVIEW_BEFORE_PERIOD_END'],
  ])('refuses %s, also in a period without orders', async (_, review, code) => {
    expect(await codes(gate(review))).toEqual([code]);
    expect(await codes(gate(review), 'V1')).toEqual([]);
  });

  it('refuses a full close when the settings of version 2 are gone but its money was recorded', async () => {
    await bookOrder(ORDER, '1004', 500);
    config.orderEscrowV2 = null;
    expect(await codes()).toEqual(['ORDER_V2_PERIOD_UNREAD']);
    expect(await codes(gate(), 'V1')).toEqual([]);
  });

  it('is held for version 2 by its own money only, not by a batch of version 1', async () => {
    await bookOrder(ORDER, '1004', 500);
    const entryId = await entry('7', '50', 400);
    const batch = await database.query(
      `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by)
       VALUES ('open', $1, 'USDC', '50', 'DRAFT', 'user:creator') RETURNING id`,
      [periodId],
    );
    // Without entries nobody can say which version the batch belongs to.
    expect(await codes(gate(), 'V2')).toEqual(['BATCH_NOT_CLOSED']);
    await database.query(
      `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
       VALUES ($1, $2, 'ALLOCATED', '50', 'user:creator')`,
      [batch.rows[0].id, entryId],
    );
    expect(await codes(gate(), 'V2')).toEqual([]);
    expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
  });

  it('refuses a batch that would pay out both versions', async () => {
    const [first, second] = [await entry('7', '50', 400), await bookOrder(ORDER, '1004', 500)];
    await database.query(
      "UPDATE treasury_ledger_entries SET canonicality_state = 'CANONICAL', canonicality_verified_at = NOW(), block_hash = $1, log_index = 0, log_address = $2, log_identity_hash = $3",
      [word('f'), ESCROW, 'd'.repeat(64)],
    );
    const batch = await queries.createSweepBatch({
      batchKey: 'mixed',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: '1054',
      createdBy: 'user:creator',
    } as never);
    const allocate = (ledgerEntryId: number) =>
      queries.addSweepBatchEntry({
        sweepBatchId: batch.id,
        ledgerEntryId,
        allocatedBy: 'user:maker',
      });
    await allocate(first);
    await expect(allocate(second)).rejects.toThrow('two escrow versions');
    expect(await queries.listSweepBatchEntries(batch.id)).toHaveLength(1);
  });

  it('refuses a batch of both versions also from a release that does not check it', async () => {
    const [first, second] = [await bookOrder(ORDER, '1004', 500), await entry('7', '50', 400)];
    const batch = await database.query(
      `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by,
         order_v2_reference)
       VALUES ('old release', $1, 'USDC', '1054', 'DRAFT', 'user:creator', $2) RETURNING id`,
      [periodId, word('9')],
    );
    const allocate = (entryId: number, amount: string) =>
      database.query(
        `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
         VALUES ($1, $2, 'ALLOCATED', $3, 'user:creator')`,
        [batch.rows[0].id, entryId, amount],
      );
    await allocate(first, '1004');
    await expect(allocate(second, '50')).rejects.toThrow('two escrow versions');
  });

  it('takes a fee of version 2 off the chain only as a whole', async () => {
    const feeEventId = await feeEvent(ORDER, '1004', 500);
    const entryId = await entry(ORDER, '1004', 500, feeEventId);
    const loseEntry =
      "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE id = $1";
    await expect(database.query(loseEntry, [entryId])).rejects.toThrow('as a whole');
    expect((await queries.getLedgerEntryById(entryId))?.canonicality_state).toBe('UNVERIFIED');

    const v1 = await entry('7', '50', 400);
    await database.query(loseEntry, [v1]);
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query(loseEntry, [entryId]);
      await client.query(
        'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        [feeEventId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await queries.getLedgerEntryById(entryId))?.canonicality_state).toBe('ORPHANED');
  });

  describe('a finding of custody and security', () => {
    const SHARED = 'SHARED_AUTHORITY_UNDER_INVESTIGATION';
    const find = async (finding: string, feeEventId: number) =>
      (
        await database.query(
          `INSERT INTO treasury_order_v2_resolutions (order_v2_fee_event_id, action, finding, reason,
             evidence_reference, proposed_by)
           VALUES ($1, 'ESCALATE', $2, 'test', 'case', 'user:maker') RETURNING id`,
          [feeEventId, finding],
        )
      ).rows[0].id as number;
    const decide = (resolutionId: number, decision: string) =>
      database.query(
        `INSERT INTO treasury_order_v2_resolution_decisions (resolution_id, decision, decided_by)
         VALUES ($1, $2, 'user:checker')`,
        [resolutionId, decision],
      );
    /** One fee of each version, and an open batch with the fee of version 1. */
    const bookBoth = async () => {
      const feeEventId = await feeEvent(ORDER, '1004', 500);
      await entry(ORDER, '1004', 500, feeEventId);
      const v1 = await entry('7', '50', 400);
      const batch = await database.query(
        `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by)
         VALUES ('v1', $1, 'USDC', '50', 'DRAFT', 'user:creator') RETURNING id`,
        [periodId],
      );
      await database.query(
        `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
         VALUES ($1, $2, 'ALLOCATED', '50', 'user:creator')`,
        [batch.rows[0].id, v1],
      );
      const pay = () =>
        database.query(
          "INSERT INTO payout_lifecycle_events (ledger_entry_id, state) VALUES ($1, 'EXTERNAL_EXECUTION_CONFIRMED')",
          [v1],
        );
      const submit = () =>
        database.query("UPDATE sweep_batches SET status = 'PENDING_APPROVAL' WHERE id = $1", [
          batch.rows[0].id,
        ]);
      return { feeEventId, v1, pay, submit };
    };

    it('about the shared authority stops the money and the close of both versions', async () => {
      const { feeEventId, v1, pay, submit } = await bookBoth();
      const finding = await find('COMPROMISED_AUTHORITY', feeEventId);
      const stopped = async () => {
        expect(await codes(gate(), 'V1')).toContain(SHARED);
        expect(await codes(gate(), 'V2')).toContain(SHARED);
        expect(await codes()).toContain(SHARED);
        expect(await queries.listHeldOrderV2Entries([v1])).toEqual(new Set([v1]));
        await expect(submit()).rejects.toThrow('held for custody and security');
        await expect(pay()).rejects.toThrow('held for custody and security');
      };
      await stopped();
      await decide(finding, 'APPROVED');
      await stopped();

      const { rows } = await database.query(
        'SELECT count(*)::int AS steps FROM payout_lifecycle_events',
      );
      expect(rows[0].steps).toBe(0);
    });

    it('lets both versions go on after another person rejected it', async () => {
      const { feeEventId, v1, pay, submit } = await bookBoth();
      await decide(await find('COMPROMISED_AUTHORITY', feeEventId), 'REJECTED');
      expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
      expect(await codes(gate(), 'V2')).toEqual([]);
      expect(await queries.listHeldOrderV2Entries([v1])).toEqual(new Set());
      await submit();
      await pay();
    });

    it.each(['UNCERTAIN_SIGNING', 'UNAUTHORIZED_WITHDRAWAL'])(
      'about one order of version 2 (%s) leaves version 1 alone',
      async (finding) => {
        const { feeEventId, pay, submit } = await bookBoth();
        await find(finding, feeEventId);
        expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
        expect(await codes(gate(), 'V2')).toEqual(['ORDER_V2_HELD_FOR_CUSTODY']);
        await submit();
        await pay();
      },
    );

    it('stops a close whose evidence was read before it', async () => {
      const feeEventId = await feeEvent(ORDER, '1004', 500);
      await entry(ORDER, '1004', 500, feeEventId);
      await entry('7', '50', 400);
      await queries.updateAccountingPeriodStatus({
        periodId,
        status: 'PENDING_CLOSE',
        actor: 'user:maker',
      });
      const packets = {
        V1: await loadPacket(periodId, gate(), 'V1'),
        V2: await loadPacket(periodId, gate(), 'V2'),
        ALL: await loadPacket(periodId, gate()),
      };
      expect(Object.values(packets).map(({ ready_for_close }) => ready_for_close)).toEqual([
        true,
        true,
        true,
      ]);
      const closeScope = (scope: SettlementScope) =>
        queries.closeAccountingPeriodScope({
          periodId,
          scope,
          actor: 'user:approver',
          closeReason: null,
          packet: packets[scope],
        });
      const closeAll = () =>
        queries.updateAccountingPeriodStatus({
          periodId,
          status: 'CLOSED',
          actor: 'user:approver',
          closePacket: packets.ALL,
        });
      const NEW = 'Read the close packet of the period again';

      const shared = await find('COMPROMISED_AUTHORITY', feeEventId);
      await expect(closeScope('V1')).rejects.toThrow(NEW);
      await expect(closeScope('V2')).rejects.toThrow(NEW);
      await expect(closeAll()).rejects.toThrow(NEW);
      await decide(shared, 'REJECTED');

      const narrow = await find('UNCERTAIN_SIGNING', feeEventId);
      await expect(closeScope('V2')).rejects.toThrow(NEW);
      await expect(closeAll()).rejects.toThrow(NEW);
      expect(await closeScope('V1')).toMatchObject({ scope: 'V1' });
      await decide(narrow, 'REJECTED');

      await feeEvent(null, '4', 600);
      await expect(closeScope('V2')).rejects.toThrow(NEW);
      await expect(closeAll()).rejects.toThrow(NEW);
      expect((await queries.getAccountingPeriodById(periodId))?.status).toBe('PENDING_CLOSE');
    });

    it('waits for a finding that is being written, and then stops the close', async () => {
      const feeEventId = await feeEvent(ORDER, '1004', 500);
      await entry(ORDER, '1004', 500, feeEventId);
      await queries.updateAccountingPeriodStatus({
        periodId,
        status: 'PENDING_CLOSE',
        actor: 'user:maker',
      });
      const packet = await loadPacket(periodId, gate(), 'V1');
      const writer = await database.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(
          `INSERT INTO treasury_order_v2_resolutions (order_v2_fee_event_id, action, finding, reason,
             evidence_reference, proposed_by)
           VALUES ($1, 'ESCALATE', 'COMPROMISED_AUTHORITY', 'test', 'case', 'user:maker')`,
          [feeEventId],
        );
        const closing = queries
          .closeAccountingPeriodScope({
            periodId,
            scope: 'V1',
            actor: 'user:approver',
            closeReason: null,
            packet,
          })
          .then(
            () => 'closed',
            (error: Error) => error.message,
          );
        await waitForLock();
        await writer.query('COMMIT');
        expect(await closing).toContain('Something new stops this close');
      } finally {
        writer.release();
      }
    });
  });

  describe('what changed after the evidence of a close was read', () => {
    const NEW = 'Read the close packet of the period again';
    let feeEventId: number;
    let close: (scope: SettlementScope | 'ALL') => Promise<unknown>;

    beforeEach(async () => {
      feeEventId = await feeEvent(ORDER, '1004', 500);
      await entry(ORDER, '1004', 500, feeEventId);
      await entry('7', '50', 400);
      await queries.updateAccountingPeriodStatus({
        periodId,
        status: 'PENDING_CLOSE',
        actor: 'user:maker',
      });
      const packets = {
        V1: await loadPacket(periodId, gate(), 'V1'),
        V2: await loadPacket(periodId, gate(), 'V2'),
        ALL: await loadPacket(periodId, gate()),
      };
      expect(Object.values(packets).every((packet) => packet.ready_for_close)).toBe(true);
      close = (scope) =>
        scope === 'ALL'
          ? queries.updateAccountingPeriodStatus({
              periodId,
              status: 'CLOSED',
              actor: 'user:approver',
              closePacket: packets.ALL,
            })
          : queries.closeAccountingPeriodScope({
              periodId,
              scope,
              actor: 'user:approver',
              closeReason: null,
              packet: packets[scope],
            });
    });

    const setCursor = (nextBlock: number) =>
      database.query(
        "UPDATE treasury_ingestion_state SET next_block_number = $1 WHERE cursor_name = 'order_v2_fee_events'",
        [nextBlock],
      );
    const loseFee = async () => {
      const client = await database.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE order_v2_fee_event_id = $1",
          [feeEventId],
        );
        await client.query(
          'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
          [feeEventId],
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
    const expectOnlyVersion1Closes = async () => {
      await expect(close('V2')).rejects.toThrow(NEW);
      await expect(close('ALL')).rejects.toThrow(NEW);
      expect(await close('V1')).toMatchObject({ scope: 'V1' });
    };

    it('stops version 2 when blocks must be read again, whether or not they were by now', async () => {
      await loseFee();
      await setCursor(500);
      await expect(close('V2')).rejects.toThrow(NEW);
      await expect(close('ALL')).rejects.toThrow(NEW);
      await setCursor(2100);
      await expectOnlyVersion1Closes();
    });

    it('waits for a fee that is leaving the chain, and then stops version 2', async () => {
      const writer = await database.connect();
      try {
        // The steps of an orphaning, with the cursor last.
        await writer.query('BEGIN');
        await writer.query(
          'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
          [feeEventId],
        );
        await writer.query(
          "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE order_v2_fee_event_id = $1",
          [feeEventId],
        );
        await writer.query('LOCK TABLE treasury_ingestion_state IN EXCLUSIVE MODE');
        const closing = close('V2').then(
          () => 'closed',
          (error: Error) => error.message,
        );
        await waitForLock();
        await writer.query('COMMIT');
        expect(await closing).toContain(NEW);
      } finally {
        writer.release();
      }
    });

    it('stops version 2 while the blocks of the period are being read again', async () => {
      await setCursor(500);
      await expectOnlyVersion1Closes();
    });

    it('stops version 2 when a fee was recorded while the evidence was being read', async () => {
      const reviewing = {
        ...(gate() as { readOrderV2Review: () => Promise<OrderV2Review> }),
        readOrderV2Review: async () => {
          await entry(HIDDEN, '4', 600, await feeEvent(HIDDEN, '4', 600));
          return (
            gate() as { readOrderV2Review: () => Promise<OrderV2Review> }
          ).readOrderV2Review();
        },
      } as never;
      const packet = await loadPacket(periodId, reviewing, 'V2');
      await expect(
        queries.closeAccountingPeriodScope({
          periodId,
          scope: 'V2',
          actor: 'user:approver',
          closeReason: null,
          packet,
        }),
      ).rejects.toThrow(NEW);
    });

    it('stops the whole period when its evidence was read before version 2 had money', async () => {
      const { order_v2_marks: _read, ...withoutVersion2 } = await loadPacket(periodId, gate());
      await expect(
        queries.updateAccountingPeriodStatus({
          periodId,
          status: 'CLOSED',
          actor: 'user:approver',
          closePacket: { ...withoutVersion2, order_v2_marks: null },
        }),
      ).rejects.toThrow(NEW);
    });

    it('stops version 2 when the period has a fee that the evidence does not have', async () => {
      await entry(HIDDEN, '4', 600, await feeEvent(HIDDEN, '4', 600));
      await expectOnlyVersion1Closes();
    });

    it('stops version 2 when a fee was reversed and booked again', async () => {
      await database.query(
        `INSERT INTO payout_lifecycle_events (ledger_entry_id, state)
         SELECT id, 'PENDING_REVIEW' FROM treasury_ledger_entries WHERE order_v2_fee_event_id = $1`,
        [feeEventId],
      );
      for (const action of ['REVERSE', 'RESTORE'] as const) {
        const { id } = await queries.insertOrderV2Resolution({
          feeEventId,
          action,
          finding: null,
          components:
            action === 'RESTORE'
              ? [{ componentType: 'PLATFORM_FEE', amountRaw: '1004', metadata: {} }]
              : null,
          sweepEvidence: null,
          reason: 'test',
          evidenceReference: 'case',
          actor: 'user:maker',
        } as never);
        await queries.decideOrderV2Resolution({
          resolutionId: id,
          decision: 'APPROVED',
          actor: 'user:checker',
          note: null,
        });
      }
      await expectOnlyVersion1Closes();
    });

    it.each(['V2', 'ALL'] as const)(
      'lets %s close when only the next period went on',
      async (scope) => {
        await entry(HIDDEN, '4', 1200, await feeEvent(HIDDEN, '4', 1200));
        await setCursor(2100);
        expect(await close(scope)).toBeTruthy();
      },
    );
  });

  it('reverses a fee in the period that found the reorganization, and leaves the earlier one alone', async () => {
    await feeEvent(ORDER, '1004', 500, at(1500));
    await feeEvent(HIDDEN, '6', 700);
    await feeEvent(null, '4', 1200);
    expect(await queries.readOrderV2Liability(at(0), at(1000))).toEqual({
      opening_raw: '0',
      accruals_raw: '1010',
      reversals_raw: '0',
      withdrawals_raw: '0',
      closing_raw: '1010',
    });
    expect(await queries.readOrderV2Liability(at(1001), at(2000))).toEqual({
      opening_raw: '1010',
      accruals_raw: '0',
      reversals_raw: '1004',
      withdrawals_raw: '4',
      closing_raw: '2',
    });
    expect(
      await queries.sumOrderV2OutstandingFees({ chainId: 31337, escrowAddress: ESCROW }, 2000),
    ).toBe(2n);
  });

  it('counts a fee that came back in another block when it was recorded again', async () => {
    await feeEvent(ORDER, '1004', 500, at(1500));
    // The new block has a time inside the closed period.
    const again = await feeEvent(ORDER, '1004', 501);
    await database.query('UPDATE treasury_order_v2_fee_events SET created_at = $2 WHERE id = $1', [
      again,
      at(1600),
    ]);
    expect(await queries.readOrderV2Liability(at(0), at(1000))).toMatchObject({
      accruals_raw: '1004',
      closing_raw: '1004',
    });
    expect(await queries.readOrderV2Liability(at(1001), at(2000))).toEqual({
      opening_raw: '1004',
      accruals_raw: '1004',
      reversals_raw: '1004',
      withdrawals_raw: '0',
      closing_raw: '1004',
    });
  });

  it('counts a fee at the moment between two periods once', async () => {
    await feeEvent(ORDER, '1004', 1000);
    expect(await queries.readOrderV2Liability(at(0), at(1000))).toMatchObject({
      accruals_raw: '1004',
      closing_raw: '1004',
    });
    expect(await queries.readOrderV2Liability(at(1000), at(2000))).toMatchObject({
      opening_raw: '1004',
      accruals_raw: '0',
      closing_raw: '1004',
    });
  });

  it('says when unswept fees of version 1 were never assessed', async () => {
    await entry('7', '50', 400);
    expect((await loadPacket(periodId, gate(), 'V1')).warning_issues).toContainEqual(
      expect.objectContaining({
        code: 'VERSION_1_FEES_NOT_ASSESSED',
        details: { entryCount: 1, amountRaw: '50' },
      }),
    );
  });

  it('keeps the evidence of a full close, whatever is recorded later', async () => {
    await bookOrder(ORDER, '1004', 500);
    const closePacket = await loadPacket(periodId, gate());
    expect(await queries.getStoredClosePacket(periodId, 'ALL')).toBeNull();
    await queries.updateAccountingPeriodStatus({
      periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    const close = (packet: typeof closePacket) =>
      queries.updateAccountingPeriodStatus({
        periodId,
        status: 'CLOSED',
        actor: 'user:approver',
        closePacket: packet,
      });
    // Without its evidence the period does not close either.
    const { ready_for_close: _, ...incomplete } = closePacket;
    await expect(close(incomplete as never)).rejects.toThrow('check constraint');
    expect((await queries.getAccountingPeriodById(periodId))?.status).toBe('PENDING_CLOSE');
    await close(closePacket);
    await bookOrder(HIDDEN, '6', 600);
    expect((await queries.getStoredClosePacket(periodId, 'ALL'))?.order_v2_liability).toMatchObject(
      { closing_raw: '1004' },
    );
  });

  it('keeps the close of one version with its evidence, once, by somebody who did not prepare it', async () => {
    const packet = await loadPacket(periodId, gate(), 'V1');
    const close = (actor: string, changes = {}) =>
      queries.closeAccountingPeriodScope({
        periodId,
        scope: 'V1',
        actor,
        closeReason: null,
        packet: { ...packet, ...changes },
      });
    await expect(close('user:approver')).rejects.toThrow('Invalid accounting period transition');
    await queries.updateAccountingPeriodStatus({
      periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    await expect(close('user:maker')).rejects.toThrow('different actor');
    await expect(close('user:creator')).rejects.toThrow('different actor');
    await expect(close('user:approver', { ready_for_close: false })).rejects.toThrow(
      'check constraint',
    );
    expect(await close('user:approver')).toMatchObject({ scope: 'V1', closed_by: 'user:approver' });
    await expect(close('user:approver')).rejects.toThrow('already closed for V1');
    expect((await queries.getAccountingPeriodById(periodId))?.status).toBe('PENDING_CLOSE');
  });

  describe('an earlier release that does not know version 2', () => {
    /** Exactly what it runs: no packet, and every ledger entry in one export. */
    const close = () =>
      queries.updateAccountingPeriodStatus({ periodId, status: 'CLOSED', actor: 'user:approver' });
    const capture = async () => {
      const job = await database.query(
        `INSERT INTO treasury_export_jobs (id, caller_id, idempotency_key_hash, request_hash, cutoff, status, attempt,
           access_expires_at)
         VALUES (gen_random_uuid(), 'test', $1, $1, NOW(), 'BUILDING', 1, NOW() + INTERVAL '1 hour') RETURNING id`,
        [String((nextLog += 1)).padStart(64, '0')],
      );
      return database.query(
        `INSERT INTO treasury_export_rows (job_id, attempt, position, ledger_entry_id, captured_row, source_evidence)
         SELECT $1, 1, row_number() OVER (ORDER BY e.id) - 1, e.id, to_jsonb(e), '{}'::jsonb
         FROM treasury_ledger_entries e`,
        [job.rows[0].id],
      );
    };
    beforeEach(() =>
      queries.updateAccountingPeriodStatus({
        periodId,
        status: 'PENDING_CLOSE',
        actor: 'user:maker',
      }),
    );

    it('closes and exports as before while version 2 has no money', async () => {
      await entry('7', '100', 10);
      expect((await capture()).rowCount).toBe(1);
      expect((await close()).status).toBe('CLOSED');
    });

    it('cannot close a period without the evidence, or export the fees of version 2', async () => {
      await entry('7', '100', 10);
      await bookOrder(ORDER, '1004', 20);
      await expect(close()).rejects.toThrow('treasury_period_close_needs_its_evidence');
      expect((await queries.getAccountingPeriodById(periodId))?.status).toBe('PENDING_CLOSE');
      await expect(capture()).rejects.toThrow('treasury_export_rows_are_of_one_version');
    });
  });
});
