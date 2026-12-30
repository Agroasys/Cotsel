/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Fees of Order Escrow V2 from the finalized event to the ledger, with the real schema.
 */
import { Pool, type PoolClient } from 'pg';
import { id } from 'ethers';
import { DEPLOYMENT, OrderV2Chain, indexerOf } from './helpers/orderV2Chain';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;
const FEES = { logisticsFee: 3_000_000n, platformFees: 14_000_000n };
const TOTAL = 17_000_000n;
const BOOKED = [
  ['LOGISTICS', '3000000'],
  ['PLATFORM_FEE', '10000000'],
  ['SETTLEMENT_SUPPORT_FEE', '4000000'],
];

describePostgres('order escrow V2 fees (postgres)', () => {
  jest.setTimeout(120_000);
  let cleanup: (() => Promise<void>) | undefined;
  let database: Pool;
  let connection: typeof import('../src/database/connection');
  let queries: typeof import('../src/database/queries');
  let ingestionModule: typeof import('../src/core/orderV2FeeIngestion');
  let feesModule: typeof import('../src/core/orderV2Fees');
  let config: typeof import('../src/config').config;
  let chain: OrderV2Chain;
  const order = id('order one');

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_order_v2');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    jest.resetModules();
    connection = await import('../src/database/connection');
    queries = await import('../src/database/queries');
    ingestionModule = await import('../src/core/orderV2FeeIngestion');
    feesModule = await import('../src/core/orderV2Fees');
    ({ config } = await import('../src/config'));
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
    chain = new OrderV2Chain();
    config.ingestBatchSize = 100;
    config.ingestMaxEvents = 2000;
    await database.query(
      'TRUNCATE treasury_order_v2_fee_events, treasury_ledger_entries, payout_lifecycle_events CASCADE',
    );
  });

  const ingest = (toBlock = 500, options: Parameters<typeof indexerOf>[1] = {}, fromBlock = 0) => {
    const indexer = indexerOf(chain, options);
    const reader = new feesModule.OrderV2FeeReader(chain, DEPLOYMENT, indexer.fetchFunding);
    return new ingestionModule.OrderV2FeeIngestion(DEPLOYMENT, indexer, reader).ingest(
      fromBlock,
      toBlock,
    );
  };
  const ledger = async (key = order) =>
    (
      await database.query(
        `SELECT component_type, amount_raw FROM treasury_ledger_entries WHERE trade_id = $1 ORDER BY component_type`,
        [key],
      )
    ).rows.map((row) => [row.component_type, row.amount_raw]);
  const feeEvents = async () =>
    (
      await database.query(
        'SELECT disposition, amount_raw, order_key, quarantine_reason FROM treasury_order_v2_fee_events ORDER BY id',
      )
    ).rows;

  const orphan = (entry: Record<string, never>) =>
    queries.recordLedgerEntryOrphaned({
      ledgerEntryId: entry.id,
      entryKey: entry.entry_key,
      tradeId: entry.trade_id,
      txHash: entry.tx_hash,
      blockNumber: entry.block_number,
      expectedBlockHash: entry.block_hash,
      observedBlockHash: id('other'),
      observedBlockNumber: 20,
      observedLogIndex: 0,
      reorgDepth: 1,
      stableBlockNumber: 500,
      mismatchReason: 'BLOCK_HASH_MISMATCH',
      detail: 'test',
      cancelFromState: 'PENDING_REVIEW',
      actor: 'test',
    });
  const waitForLock = async (waiting = 1) => {
    for (let round = 0; round < 200; round += 1) {
      const { rows } = await database.query(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0].count >= waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Nothing waits for a lock');
  };

  it('books each signed component of an origin release once, also when the blocks are read again', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    expect(await ingest()).toEqual({ fetched: 1, inserted: 3, nextBlockNumber: 501 });
    expect(await ledger()).toEqual(BOOKED);
    expect(await ingest()).toEqual({ fetched: 1, inserted: 0, nextBlockNumber: 501 });
    expect(await ledger()).toEqual(BOOKED);
    const { rows } = await database.query(
      `SELECT DISTINCT e.trade_id, e.log_address, e.canonicality_state, e.source_timestamp, p.state
       FROM treasury_ledger_entries e JOIN payout_lifecycle_events p ON p.ledger_entry_id = e.id`,
    );
    expect(rows).toEqual([
      {
        trade_id: order,
        log_address: DEPLOYMENT.escrowAddress,
        canonicality_state: 'UNVERIFIED',
        source_timestamp: expect.any(Date),
        state: 'PENDING_REVIEW',
      },
    ]);
  });

  it('writes nothing of an event when one of its components fails, and books it whole afterwards', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    await database.query(`ALTER TABLE treasury_ledger_entries
      ADD CONSTRAINT crash CHECK (component_type <> 'SETTLEMENT_SUPPORT_FEE')`);
    await expect(ingest()).rejects.toThrow(/crash/);
    await database.query('ALTER TABLE treasury_ledger_entries DROP CONSTRAINT crash');
    expect(await ledger()).toEqual([]);
    expect(await feeEvents()).toEqual([]);
    await ingest();
    expect(await ledger()).toEqual(BOOKED);
  });

  it('keeps a partly kept fee apart, books no guess and stops the period close', async () => {
    chain.fund(order, 10, FEES);
    chain.refund(order, 20, 5_000_000n);
    expect(await ingest()).toMatchObject({ inserted: 0, nextBlockNumber: 501 });
    expect(await ledger()).toEqual([]);
    expect(await feeEvents()).toEqual([
      {
        disposition: 'QUARANTINED',
        amount_raw: '5000000',
        order_key: order,
        quarantine_reason: expect.stringContaining('5000000 of 17000000'),
      },
    ]);
    const { loadTreasuryAccountingPeriodClosePacket } = await import('../src/core/closeReporting');
    const { ReconciliationGateService } = await import('../src/core/reconciliationGate');
    const at = (seconds: number) => new Date((1_800_000_000 + seconds) * 1000);
    const period = await queries.createAccountingPeriod({
      periodKey: 'order-v2',
      startsAt: at(0),
      endsAt: at(1000),
      createdBy: 'finance:maker',
      metadata: {},
    });
    const packet = await loadTreasuryAccountingPeriodClosePacket(
      period.id,
      new ReconciliationGateService({ pool: null }),
    );
    expect(packet.ready_for_close).toBe(false);
    // Version 2 is not configured here. Its recorded money still holds the close.
    expect(packet.blocking_issues).toEqual([
      expect.objectContaining({ code: 'ORDER_V2_PERIOD_UNREAD' }),
      expect.objectContaining({ code: 'ORDER_V2_FEE_QUARANTINED', trade_id: order }),
    ]);
  });

  it('books fees kept in full before the origin release, and nothing for an end without fees', async () => {
    const [other, third] = [id('order two'), id('order three')];
    for (const key of [order, other, third]) chain.fund(key, 10, FEES);
    chain.refund(order, 20, TOTAL);
    chain.settle(other, 21, TOTAL);
    chain.refund(third, 22, 0n);
    await ingest();
    expect(await ledger(order)).toEqual(BOOKED);
    expect(await ledger(other)).toEqual(BOOKED);
    expect(await ledger(third)).toEqual([]);
    expect(await feeEvents()).toHaveLength(2);
  });

  it('refuses a second earning of the same order', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    chain.settle(order, 30, TOTAL);
    await expect(ingest()).rejects.toThrow(/one_accrual/);
    expect(await ledger()).toEqual(BOOKED);
  });

  it('reads several events of one block over page borders without a loss', async () => {
    const keys = [1, 2, 3, 4, 5].map((number) => id(`order ${number}`));
    for (const key of keys) chain.fund(key, 10, FEES);
    for (const key of keys) chain.releaseOrigin(key, 20, TOTAL);
    config.ingestBatchSize = 2;
    config.ingestMaxEvents = 2;
    expect(await ingest()).toMatchObject({ nextBlockNumber: 20, fetched: 2 });
    expect(await ingest(500, {}, 20)).toEqual({ fetched: 5, inserted: 9, nextBlockNumber: 501 });
    for (const key of keys) expect(await ledger(key)).toEqual(BOOKED);
  });

  it('does not call its coverage complete when the escrow holds fees that no event explains', async () => {
    chain.fund(order, 10, FEES);
    const missed = chain.releaseOrigin(order, 20, TOTAL);
    await expect(ingest(500, { hide: [missed.txHash] })).rejects.toThrow(/same fee events/);
    await ingest();
    chain.sweep(id('batch'), 30, 5_000_000n);
    await ingest();
    expect(await queries.sumOrderV2OutstandingFees(DEPLOYMENT, 500)).toBe(12_000_000n);
    expect(await queries.sumOrderV2OutstandingFees(DEPLOYMENT, 29)).toBe(TOTAL);
    expect(await ledger()).toEqual(BOOKED);
  });

  it.each([
    [
      'another agreement than the escrow recorded',
      { digest: id('forged') },
      /differs from the agreement/,
    ],
    // Treasury then runs with the wrong ABI. A stop can be repaired, a recorded quarantine cannot.
    ['a funding call that this version cannot read', { data: '0x00000001' }, /not supported/],
  ])('refuses %s', async (_name, change, message) => {
    chain.fund(order, 10, FEES, change);
    chain.releaseOrigin(order, 20, TOTAL);
    await expect(ingest()).rejects.toThrow(message);
    expect(await feeEvents()).toEqual([]);
  });

  it('sets the fee of an order funded through another contract apart, and books the next order', async () => {
    const next = id('order two');
    chain.fund(order, 10, FEES, { to: `0x${'44'.repeat(20)}` });
    chain.fund(next, 11, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    chain.releaseOrigin(next, 21, TOTAL);
    expect(await ingest()).toMatchObject({ inserted: 3, nextBlockNumber: 501 });
    expect(await ledger(order)).toEqual([]);
    expect(await ledger(next)).toEqual(BOOKED);
    expect((await feeEvents())[0]).toEqual({
      disposition: 'QUARANTINED',
      amount_raw: String(TOTAL),
      order_key: order,
      quarantine_reason: expect.stringContaining('cannot be read from its funding call'),
    });
  });

  it('notices a missed earning and an equal missed sweep, which leave the held amount unchanged', async () => {
    chain.fund(order, 10, FEES);
    const earned = chain.releaseOrigin(order, 20, TOTAL);
    const swept = chain.sweep(id('batch'), 30, TOTAL);
    await expect(ingest(500, { hide: [earned.txHash, swept.txHash] })).rejects.toThrow(
      /indexer does not report the same fee events as the chain/,
    );
    await ingest();
    expect(await ledger()).toEqual(BOOKED);
  });

  it('notices fees that an earlier window should have recorded', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    await expect(ingest(500, {}, 21)).rejects.toThrow(
      'Order escrow V2 holds 17000000 in fees at block 500, but the recorded events explain 0',
    );
  });

  it('notices a missed event also in a window that stops at the event limit', async () => {
    const [second, third] = [id('order two'), id('order three')];
    for (const key of [order, second, third]) chain.fund(key, 10, FEES);
    const missed = chain.releaseOrigin(order, 20, TOTAL);
    chain.releaseOrigin(second, 21, TOTAL);
    chain.releaseOrigin(third, 22, TOTAL);
    config.ingestBatchSize = 1;
    config.ingestMaxEvents = 2;
    await expect(ingest(500, { hide: [missed.txHash] })).rejects.toThrow(/same fee events/);
  });

  it('asks the chain for logs in bounded ranges that start at the deployment and leave no gap', async () => {
    await ingest(6000);
    expect(chain.logRanges[0][0]).toBe(5);
    expect(chain.logRanges[chain.logRanges.length - 1][1]).toBe(6000);
    chain.logRanges.forEach(([from, to], index) => {
      expect(to - from).toBeLessThan(2000);
      if (index > 0) expect(from).toBe(chain.logRanges[index - 1][1] + 1);
    });
  });

  it('refuses a node that has no state at the deployment, and a wrong deployment block', async () => {
    chain.oldestState = 100;
    await expect(ingest()).rejects.toThrow(/was not deployed in the given block/);
    chain.oldestState = 4;
    await expect(ingest()).rejects.toThrow(/was not deployed in the given block/);
  });

  it('books nothing from an address with other code, and books it once the code is the reviewed one', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    const reviewed = chain.code;
    chain.code = '0x61';
    await expect(ingest()).rejects.toThrow(/does not match its reviewed identity/);
    expect(await feeEvents()).toEqual([]);
    expect(await ledger()).toEqual([]);
    chain.code = reviewed;
    await ingest();
    expect(await ledger()).toEqual(BOOKED);
  });

  describe('when a fee is orphaned during a run', () => {
    const CURSOR = 'order_v2_fee_events';
    const setCursor = async (block: number) => {
      await queries.readIngestionCursor(CURSOR);
      await database.query(
        'UPDATE treasury_ingestion_state SET next_block_number = $2 WHERE cursor_name = $1',
        [CURSOR, block],
      );
    };
    const orphanFirst = async () => {
      const { rows } = await database.query(
        'SELECT * FROM treasury_ledger_entries ORDER BY id LIMIT 1',
      );
      return orphan(rows[0]);
    };

    it.each([
      ['above', 40],
      ['at', 20],
      ['below', 10],
    ])(
      'does not advance the cursor past it, with the cursor %s its block',
      async (_, startedAt) => {
        chain.fund(order, 5, FEES);
        chain.releaseOrigin(order, 20, TOTAL);
        await setCursor(startedAt);
        const started = await queries.readIngestionCursor(CURSOR);
        await ingest();
        await orphanFirst();
        await expect(queries.advanceIngestionCursor(CURSOR, started, 501, 500)).rejects.toThrow(
          /must be read again/,
        );
        const next = await queries.readIngestionCursor(CURSOR);
        expect(next.blockNumber).toBeLessThanOrEqual(20);
        await queries.advanceIngestionCursor(CURSOR, next, 501, 500);
        expect((await queries.readIngestionCursor(CURSOR)).blockNumber).toBe(501);
      },
    );

    /** Holds the cursors as a run does while it saves, and lets go also when the test fails. */
    const whileCursorsAreHeld = async (work: (holder: PoolClient) => Promise<void>) => {
      const holder = await database.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM treasury_ingestion_state FOR UPDATE');
        await work(holder);
        await holder.query('COMMIT');
      } catch (error) {
        await holder.query('ROLLBACK');
        throw error;
      } finally {
        holder.release();
      }
    };

    it('takes back a cursor that a run is saving at that moment', async () => {
      chain.fund(order, 5, FEES);
      chain.releaseOrigin(order, 20, TOTAL);
      await setCursor(20);
      await ingest();
      let orphaned: Promise<unknown> = Promise.resolve();
      await whileCursorsAreHeld(async (holder) => {
        orphaned = orphanFirst();
        await waitForLock();
        await holder.query(
          'UPDATE treasury_ingestion_state SET next_block_number = 501 WHERE cursor_name = $1',
          [CURSOR],
        );
      });
      await orphaned;
      // No earlier fee proves where the chains part, so everything is read again.
      expect((await queries.readIngestionCursor(CURSOR)).blockNumber).toBe(0);
    });

    it('waits for a worker that locks the cursors in another order', async () => {
      chain.fund(order, 5, FEES);
      chain.releaseOrigin(order, 20, TOTAL);
      await setCursor(20);
      await ingest();
      const { rows } = await database.query(
        'SELECT cursor_name FROM treasury_ingestion_state ORDER BY ctid DESC',
      );
      expect(rows.length).toBeGreaterThan(1);
      const worker = await database.connect();
      let orphaned: Promise<unknown> = Promise.resolve();
      const lock = (name: string) =>
        worker.query('SELECT 1 FROM treasury_ingestion_state WHERE cursor_name = $1 FOR UPDATE', [
          name,
        ]);
      try {
        await worker.query('BEGIN');
        await lock(rows[0].cursor_name);
        orphaned = orphanFirst();
        orphaned.catch(() => undefined);
        await waitForLock();
        for (const { cursor_name } of rows.slice(1)) await lock(cursor_name);
        await worker.query('COMMIT');
      } catch (error) {
        await worker.query('ROLLBACK');
        throw error;
      } finally {
        worker.release();
      }
      expect(await orphaned).toMatchObject({ evidenceId: expect.any(Number) });
      // One piece of evidence for each component of the fee.
      expect((await queries.readIngestionCursor(CURSOR)).losses).toBe(3);
    });

    it('sets the same earning apart when it is read again before the orphaning is committed', async () => {
      chain.fund(order, 5, FEES);
      chain.releaseOrigin(order, 20, TOTAL);
      await setCursor(20);
      await ingest();
      let pending: Array<Promise<unknown>> = [];
      await whileCursorsAreHeld(async () => {
        pending = [orphanFirst()];
        await waitForLock();
        pending.push(ingest());
        await waitForLock(2);
      });
      await Promise.all(pending);
      expect((await feeEvents()).map(({ disposition }) => disposition)).toEqual([
        'BOOKED',
        'QUARANTINED',
      ]);
      expect(await ledger()).toEqual(BOOKED);
    });
  });

  it('refuses released fees that differ from the signed ones', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL - 1n);
    await expect(ingest()).rejects.toThrow(/differ from the signed agreement/);
  });

  it('stops when a recorded event sits in another block, and does not earn it twice after the reorganization', async () => {
    chain.fund(order, 10, FEES);
    chain.releaseOrigin(order, 20, TOTAL);
    await ingest();
    chain.replaceBlock(20);
    await expect(ingest()).rejects.toThrow(/has changed on the chain/);
    const { rows } = await database.query('SELECT * FROM treasury_ledger_entries ORDER BY id');
    // One component is in review and another was cancelled before, so only the first can still be cancelled.
    await database.query(
      `INSERT INTO payout_lifecycle_events (ledger_entry_id, state, actor) VALUES ($1, 'CANCELLED', 'test')`,
      [rows[2].id],
    );
    // An assessment that read the entries before goes on to the next component of the same fee.
    const first = await orphan(rows[0]);
    const repeated = await orphan(rows[1]);
    expect(first.payoutCancelled).toBe(true);
    expect(repeated.payoutCancelled).toBe(false);
    const state = await database.query(
      `SELECT e.canonicality_state,
         (SELECT count(*)::int FROM treasury_chain_reorg_events r
          WHERE r.ledger_entry_id = e.id AND r.entry_key = e.entry_key) AS evidence,
         (SELECT count(*)::int FROM payout_lifecycle_events p
          WHERE p.ledger_entry_id = e.id AND p.state = 'CANCELLED') AS cancelled
       FROM treasury_ledger_entries e ORDER BY e.id`,
    );
    expect(state.rows).toEqual(
      rows.map(() => ({ canonicality_state: 'ORPHANED', evidence: 1, cancelled: 1 })),
    );
    expect(await ingest()).toMatchObject({ inserted: 0 });
    expect((await feeEvents()).map(({ disposition }) => disposition)).toEqual([
      'BOOKED',
      'QUARANTINED',
    ]);
    expect(await queries.sumOrderV2OutstandingFees(DEPLOYMENT, 500)).toBe(TOTAL);
  });
});
