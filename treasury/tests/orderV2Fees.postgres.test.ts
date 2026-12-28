/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Fees of Order Escrow V2 from the finalized event to the ledger, with the real schema.
 */
import { Pool } from 'pg';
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
    expect(packet.blocking_issues).toEqual([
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
    await expect(ingest(500, { hide: [missed.txHash] })).rejects.toThrow(
      'Order escrow V2 holds 17000000 in fees at block 500, but the recorded events explain 0',
    );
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
    ['a funding call of another escrow version', { data: '0x00000001' }, /not supported/],
  ])('refuses %s', async (_name, change, message) => {
    chain.fund(order, 10, FEES, change);
    chain.releaseOrigin(order, 20, TOTAL);
    await expect(ingest()).rejects.toThrow(message);
    expect(await feeEvents()).toEqual([]);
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
    for (const entry of rows)
      await queries.recordLedgerEntryOrphaned({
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
        cancelFromState: null,
        actor: 'test',
      });
    expect(await ingest()).toMatchObject({ inserted: 0 });
    expect((await feeEvents()).map(({ disposition }) => disposition)).toEqual([
      'BOOKED',
      'QUARANTINED',
    ]);
    expect(await queries.sumOrderV2OutstandingFees(DEPLOYMENT, 500)).toBe(TOTAL);
  });
});
