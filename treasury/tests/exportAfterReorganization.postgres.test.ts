/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A fee leaves the chain and its blocks are read again. Until that is done, no export may give a total that looks
 * complete: the fee can be back in a block that nobody read yet.
 */
import { Pool } from 'pg';
import { consolidateExports } from '../src/core/consolidatedExport';
import type { ExportJob } from '../src/database/exportSnapshotStore';
import type { SettlementScope } from '../src/core/settlementScope';
import { alwaysCanonicalVerifier } from './helpers/chainCanonicality';
import { HEAD, MovingChain, word } from './helpers/movingChain';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const ESCROW = `0x${'e2'.repeat(20)}`;
const [EARLIER, MOVED, THIRD, FOURTH] = ['1', '2', '3', '4'].map(word);

(runPostgresIntegrationTests ? describe : describe.skip)('exports after a chain change', () => {
  jest.setTimeout(120_000);
  let cleanup: () => Promise<void>;
  let database: Pool;
  let queries: typeof import('../src/database/queries');
  let connection: typeof import('../src/database/connection');
  let config: typeof import('../src/config').config;
  let chain: MovingChain;
  let cutoff: Date;
  let sequence = 0;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_moved');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    connection = await import('../src/database/connection');
    queries = await import('../src/database/queries');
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
    config.chainId = 31337;
    config.orderEscrowV2 = { escrowAddress: ESCROW } as never;
    config.ingestBatchSize = 100;
    config.ingestMaxEvents = 2000;
    await database.query(
      `TRUNCATE treasury_export_jobs, treasury_order_v2_fee_events, treasury_ledger_entries, treasury_ingestion_state,
         treasury_ingestion_runs CASCADE`,
    );
    await database.query(
      `INSERT INTO treasury_ingestion_state (cursor_name, next_block_number, last_ingested_through_block_number,
         last_success_at)
       SELECT name, $1::int + 1, $1::int, NOW() FROM unnest(ARRAY['trade_events', 'claim_events']) AS name`,
      [HEAD],
    );
    await version1Fee('50', 1800);
    chain = new MovingChain(ESCROW);
    chain.add(EARLIER, 1850, '7');
    chain.add(MOVED, 1900, '1004');
    expect(await chain.read()).toBe('COMPLETED');
    cutoff = await now();
  });

  const now = async () => {
    const { rows } = await database.query('SELECT NOW()::timestamp AS now, pg_sleep(0.02)');
    return rows[0].now as Date;
  };
  const version1Fee = async (amountRaw: string, blockNumber: number) =>
    (
      await queries.upsertLedgerEntryWithInitialState({
        entryKey: `version-1-${(sequence += 1)}`,
        tradeId: String(sequence),
        txHash: word('c'),
        blockNumber,
        blockHash: word('f'),
        logIndex: 3,
        logAddress: ESCROW,
        logIdentityHash: 'd'.repeat(64),
        eventName: 'fee',
        componentType: 'PLATFORM_FEE',
        amountRaw,
        sourceTimestamp: new Date((1_800_000_000 + blockNumber) * 1000),
        metadata: {},
      })
    ).entry;
  const loseVersion1Fee = (entry: { id: number; entry_key: string; block_number: number }) =>
    queries.recordLedgerEntryOrphaned({
      ledgerEntryId: entry.id,
      entryKey: entry.entry_key,
      tradeId: String(sequence),
      txHash: word('c'),
      blockNumber: entry.block_number,
      expectedBlockHash: word('f'),
      observedBlockHash: word('9'),
      observedBlockNumber: entry.block_number,
      observedLogIndex: null,
      reorgDepth: 1,
      stableBlockNumber: HEAD,
      mismatchReason: 'BLOCK_HASH_MISMATCH',
      detail: 'moved',
      cancelFromState: null,
      actor: 'test',
    });
  const nextBlock = async (cursor: string) =>
    (
      await database.query(
        'SELECT next_block_number AS next FROM treasury_ingestion_state WHERE cursor_name = $1',
        [cursor],
      )
    ).rows[0].next as number;

  /** `afterCapture` runs once the rows are captured, before the export looks at the chain. */
  const exportOf = async (scope: SettlementScope, afterCapture?: () => Promise<unknown>) => {
    const { ExportSnapshotStore } = await import('../src/database/exportSnapshotStore');
    const { ExportSnapshotBuilder } = await import('../src/core/exportSnapshotBuilder');
    const { TreasuryEligibilityService } = await import('../src/core/exportEligibility');
    let pending = afterCapture;
    const eligibility = new TreasuryEligibilityService({
      provider: {
        getBlock: async (tag) => {
          const run = pending;
          pending = undefined;
          await run?.();
          return {
            number: tag === 'latest' ? chain.finalized + 10 : chain.finalized,
            hash: word('a'),
          };
        },
      },
      canonicalityVerifier: alwaysCanonicalVerifier(),
      reconciliationGate: {
        snapshotRunAnchor: async () => ({ runKey: 'run', evidenceVersion: 1 }) as never,
        assessTrades: async (ids) =>
          new Map(
            ids.map((tradeId) => [
              tradeId,
              {
                tradeId,
                status: 'CLEAR',
                runKey: 'run',
                driftCount: 0,
                freshness: 'FRESH',
                completedAt: new Date(0),
                staleRunningRunCount: 0,
                coverageFromBlock: 0,
                coverageToBlock: HEAD,
                coverageComplete: true,
                blockedReasons: [],
              },
            ]),
          ),
      },
    });
    const store = new ExportSnapshotStore(connection.pool as never);
    const caller = `caller-${(sequence += 1)}`;
    const { id } = await store.create(caller, 'key', cutoff, scope);
    await new ExportSnapshotBuilder(connection.pool as never, eligibility)
      .build(id, 6000)
      .catch(() => undefined);
    return (await store.get(caller, id)) as ExportJob;
  };
  const combined = async (afterCapture?: () => Promise<unknown>) =>
    consolidateExports(await exportOf('V1'), await exportOf('V2', afterCapture));
  const expectNoTotal = async (afterCapture?: () => Promise<unknown>) =>
    expect(await combined(afterCapture)).toMatchObject({ complete: false, totalAmountRaw: null });
  /** The fee came back after the cutoff, and a person must book it. The export then names it. */
  const expectFeeNamed = async () =>
    expect(await combined()).toMatchObject({
      complete: false,
      incompleteReasons: ['ORDER_V2_FEES_QUARANTINED'],
      quarantinedFeeAmountRaw: '1004',
    });

  it('gives the total while nothing moved', async () => {
    expect(await combined()).toMatchObject({ complete: true, totalAmountRaw: '1061' });
  });

  it('withholds a total when the fee returns above the height where the loss was observed', async () => {
    chain.move(MOVED, HEAD + 1);
    await chain.read();
    expect(await nextBlock('order_v2_fee_events')).toBe(HEAD + 1);
    chain.finalized = HEAD + 1;
    await expectNoTotal();
    chain.indexed = chain.finalized;
    expect(await chain.read()).toBe('COMPLETED');
    await expectFeeNamed();
  });

  it.each([1950, 1895])(
    'waits until a fee that moved from block 1900 to %s was read again',
    async (block) => {
      chain.move(MOVED, block);
      for (chain.indexed of [1920, 1899, 1890]) {
        if (chain.indexed < block) {
          await chain.read();
          await expectNoTotal();
        }
      }
      chain.indexed = HEAD;
      expect(await chain.read()).toBe('COMPLETED');
      await expectFeeNamed();
    },
  );

  it('waits while a limited run has read only a part, also when a later run finds nothing to do', async () => {
    chain.move(MOVED, 1950);
    chain.add(THIRD, 1910, '1');
    chain.add(FOURTH, 1920, '1');
    config.ingestBatchSize = 1;
    config.ingestMaxEvents = 3;
    expect(await chain.read()).toBe('PARTIAL');
    await expectNoTotal();
    chain.indexed = (await nextBlock('order_v2_fee_events')) - 5;
    expect(await chain.read()).toBe('COMPLETED');
    await expectNoTotal();
  });

  it('waits when the worker stopped before it could say that it read only a part', async () => {
    chain.move(MOVED, 1950);
    chain.indexed = 1920;
    await database.query(`CREATE FUNCTION stop_worker() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'stopped'; END $$;
      CREATE TRIGGER stop_worker BEFORE UPDATE OF last_success_at, last_blocked_reason ON treasury_ingestion_state
        FOR EACH ROW EXECUTE FUNCTION stop_worker()`);
    try {
      await chain.read().catch(() => undefined);
    } finally {
      await database.query('DROP FUNCTION stop_worker() CASCADE');
    }
    expect(await nextBlock('order_v2_fee_events')).toBe(1921);
    await expectNoTotal();
  });

  it('counts a fee that comes back while the export is built', async () => {
    chain.move(MOVED, 1950);
    chain.indexed = 1890;
    await chain.read();
    chain.indexed = HEAD;
    await expectNoTotal(() => chain.read());
    await expectFeeNamed();
  });

  it('finds an older lost fee behind a fee of the new chain, and goes on by itself', async () => {
    chain.add(THIRD, 1890, '100', true);
    await database.query(
      "UPDATE treasury_ingestion_state SET next_block_number = 1851 WHERE cursor_name = 'order_v2_fee_events'",
    );
    expect(await chain.read()).toBe('COMPLETED');
    await database.query(
      "UPDATE treasury_ingestion_state SET next_block_number = 1951 WHERE cursor_name = 'order_v2_fee_events'",
    );
    chain.duringRun = () => {
      chain.move(MOVED, 1885);
      chain.remove(THIRD);
      chain.add(FOURTH, 1960, '1');
    };
    expect(await chain.read()).not.toBe('COMPLETED');
    await expectNoTotal();
    expect(await chain.read()).toBe('COMPLETED');
    await expectFeeNamed();
  });

  it('is not misled by a fee of another escrow', async () => {
    await database.query(
      `INSERT INTO treasury_order_v2_fee_events (chain_id, escrow_address, event_name, order_key, amount_raw,
         disposition, quarantine_reason, tx_hash, log_index, log_identity_hash, block_number, block_hash, occurred_at)
       VALUES (31337, $1, 'OriginReleased', $2::text, '500', 'QUARANTINED', 'test', $2::text, 9, repeat('d', 64), 1897, $2::text, NOW())`,
      [`0x${'ab'.repeat(20)}`, word('6')],
    );
    chain.move(MOVED, 1890);
    expect(await chain.read()).toBe('COMPLETED');
    expect(await nextBlock('order_v2_fee_events')).toBe(HEAD + 1);
  });

  it('is not published while a fee from before the cutoff is still being stored', async () => {
    chain.add(THIRD, 1950, '500', true);
    await database.query(
      "UPDATE treasury_ingestion_state SET next_block_number = 1901 WHERE cursor_name = 'order_v2_fee_events'",
    );
    // The worker stops inside the transaction that stores the fee, until the export is over.
    const holder = await database.connect();
    try {
      await database.query(`CREATE FUNCTION hold_fee() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN PERFORM pg_advisory_xact_lock(7); RETURN NEW; END $$;
        CREATE TRIGGER hold_fee AFTER INSERT ON treasury_order_v2_fee_events
          FOR EACH ROW EXECUTE FUNCTION hold_fee()`);
      await holder.query('SELECT pg_advisory_lock(7)');
      const reading = chain.read();
      for (let waiting = 0; waiting === 0;)
        ({ waiting } = (
          await database.query(
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
          )
        ).rows[0]);
      cutoff = await now();
      const exported = await exportOf('V2');
      await holder.query('SELECT pg_advisory_unlock(7)');
      expect(await reading).toBe('COMPLETED');
      expect(exported).toMatchObject({ status: 'FAILED' });
      expect(await combined()).toMatchObject({ complete: false, quarantinedFeeAmountRaw: '500' });
    } finally {
      holder.release(true);
      await database.query('DROP FUNCTION hold_fee() CASCADE');
    }
  });

  it('refuses what a run saves when a fee was lost and the cursor stood at the right place already', async () => {
    const [first, second] = [await version1Fee('20', 1900), await version1Fee('21', 1901)];
    await loseVersion1Fee(first);
    const working = await queries.readIngestionCursor('trade_events');
    await loseVersion1Fee(second);
    expect(await nextBlock('trade_events')).toBe(working.blockNumber);
    await expect(
      queries.advanceIngestionCursor('trade_events', working, HEAD + 1, HEAD),
    ).rejects.toThrow('must be read again');
    expect(await nextBlock('trade_events')).toBe(working.blockNumber);
  });

  it('refuses what a run saves when somebody else moved the cursor', async () => {
    const working = await queries.readIngestionCursor('trade_events');
    await database.query(
      "UPDATE treasury_ingestion_state SET next_block_number = 5 WHERE cursor_name = 'trade_events'",
    );
    await expect(
      queries.advanceIngestionCursor('trade_events', working, HEAD + 2, HEAD + 1),
    ).rejects.toThrow('must be read again');
    expect(await nextBlock('trade_events')).toBe(5);
  });

  it('reads the blocks of version 1 again, whatever a run that was working saves', async () => {
    const lost = await version1Fee('20', 1900);
    cutoff = await now();
    const working = await queries.readIngestionCursor('trade_events');
    await loseVersion1Fee(lost);
    // Back to the fee before it: the lost one can be in any block after that.
    expect(await nextBlock('trade_events')).toBe(1800);
    await expect(
      queries.advanceIngestionCursor('trade_events', working, HEAD + 1, HEAD),
    ).rejects.toThrow('must be read again');
    expect(await exportOf('V1')).toMatchObject({ status: 'FAILED' });

    for (const [cursor, next] of [
      ['trade_events', 1931],
      ['claim_events', HEAD + 1],
    ] as const)
      await queries.advanceIngestionCursor(
        cursor,
        await queries.readIngestionCursor(cursor),
        next,
        next - 1,
      );
    expect(await exportOf('V1')).toMatchObject({ status: 'FAILED' });
    // Version 2 lost nothing, so it goes on.
    expect(await nextBlock('order_v2_fee_events')).toBe(HEAD + 1);
    expect(await exportOf('V2')).toMatchObject({ status: 'COMPLETE' });
  });
});
