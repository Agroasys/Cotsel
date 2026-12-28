/** SPDX-License-Identifier: Apache-2.0 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { Pool } from 'pg';
import { listTradesQuery } from '../src/core/tradeReadQueries';
import { tradeDisputesQuery } from '../src/core/tradeDisputes';
import { buildTradeRegistryVariables, TradeRegistryFilters } from '../src/core/tradeRegistryQuery';

const root = path.resolve(__dirname, '../..');
const localRequire = createRequire(__filename);
const indexerRequire = createRequire(
  path.join(root, 'indexer/node_modules/@subsquid/graphql-server/package.json'),
);
const { graphql } = indexerRequire('graphql');
const { loadModel } = indexerRequire('@subsquid/openreader/lib/tools');
const { getSchemaBuilder } = indexerRequire('@subsquid/openreader/lib/dialect');
const { PoolOpenreaderContext } = indexerRequire('@subsquid/openreader/lib/db');
const { createAdminPool, dockerAvailable, withPostgresContainer } = localRequire(
  '../../shared-db/postgres-test-support.js',
);
const describePostgres = dockerAvailable ? describe : describe.skip;

describePostgres('trade registry queries against the real indexer schema and PostgreSQL', () => {
  jest.setTimeout(120_000);

  test('filters before paging, orders large amounts exactly and bounds nested event history', async () => {
    await withPostgresContainer(async ({ port }: { port: number }) => {
      const owner: Pool = await createAdminPool(port);
      let reader: Pool | undefined;
      try {
        const manifest = localRequire('../../indexer/db/migrations.json');
        for (const entry of manifest.migrations) {
          const Migration = localRequire(path.join(root, 'indexer/db', entry.file));
          await new Migration().up(owner);
        }
        await owner.query(`
          INSERT INTO trade (id, trade_id, buyer, supplier, status, total_amount_locked,
            logistics_amount, platform_fees_amount, platform_fee_net_amount,
            settlement_support_fee_amount, supplier_first_tranche, supplier_second_tranche,
            ricardian_hash, created_at, paused)
          SELECT 'row-' || n, 'TRD-' || lpad(n::text, 4, '0'), 'buyer-' || n,
            'supplier-' || n, 'LOCKED', 9007199254740993000000::numeric + n,
            0, 0, 0, 0, 0, 0, 'hash', '2026-12-02T00:00:00Z'::timestamptz,
            n = 250 FROM generate_series(1, 250) n;
          INSERT INTO overview_snapshot (id, total_trades, locked_trades, stage1_trades,
            stage2_trades, completed_trades, disputed_trades, cancelled_trades,
            last_processed_block, last_indexed_at)
          VALUES ('singleton', 250, 250, 0, 0, 0, 0, 0, 100, now());
          INSERT INTO trade_event (id, trade_id, event_name, block_number, timestamp,
            tx_hash, log_index, transaction_index)
          SELECT 'event-' || lpad(n::text, 3, '0'), 'row-250',
            CASE WHEN n=0 THEN 'TradeLocked' ELSE 'RelayedActionExecuted' END,
            n, '2026-12-02T00:00:00Z'::timestamptz + n * interval '1 second',
            '0x' || repeat('a',64), n, 0 FROM generate_series(0,40) n;
          CREATE ROLE registry_reader LOGIN PASSWORD 'local-registry-test';
          GRANT USAGE ON SCHEMA public TO registry_reader;
          GRANT SELECT ON ALL TABLES IN SCHEMA public TO registry_reader;
        `);
        reader = new Pool({
          host: '127.0.0.1',
          port,
          database: 'postgres',
          user: 'registry_reader',
          password: 'local-registry-test',
        });
        const schema = (
          await getSchemaBuilder({ model: loadModel(path.join(root, 'indexer/schema.graphql')) })
        ).build();
        const run = async (source: string, variableValues: Record<string, unknown>) => {
          const context = new PoolOpenreaderContext('postgres', reader);
          try {
            const response = await graphql({
              schema,
              source,
              variableValues,
              contextValue: { openreader: context },
            });
            expect(response.errors).toBeUndefined();
            return response.data;
          } finally {
            await context.close();
          }
        };
        const query = async (limit: number, offset: number, filters: TradeRegistryFilters = {}) =>
          (await run(listTradesQuery, buildTradeRegistryVariables(limit, offset, filters))).trades;

        const found = await query(8, 0, { search: 'trd-0250', status: 'PAUSED' });
        expect(found.map((trade: { tradeId: string }) => trade.tradeId)).toEqual(['TRD-0250']);
        expect(found[0].events).toHaveLength(20);
        expect(found[0].events[0].blockNumber).toBe(40);
        expect(found[0].events[19].blockNumber).toBe(21);
        expect(found[0].lockEvents).toHaveLength(1);
        expect(found[0].lockEvents[0].eventName).toBe('TradeLocked');

        const active = await query(8, 0, { status: 'ACTIVE', sort: 'AMOUNT_DESC' });
        expect(active).toHaveLength(9);
        expect(active[0].tradeId).toBe('TRD-0249');
        expect(active[1].tradeId).toBe('TRD-0248');
        expect(active[0].totalAmountLocked).toBe('9007199254740993000249');

        const first = await query(8, 0);
        const second = await query(8, 8);
        expect(first.slice(0, 8).map((trade: { tradeId: string }) => trade.tradeId)).toEqual(
          Array.from({ length: 8 }, (_, index) => `TRD-${String(index + 1).padStart(4, '0')}`),
        );
        expect(second[0].tradeId).toBe('TRD-0009');
        expect(await query(8, 0, { search: 'no-such-trade' })).toEqual([]);
        expect(await query(8, 0, { search: "%' OR TRUE --" })).toEqual([]);
        expect((await query(8, 0, { search: 'SuPpLiEr-250' }))[0].tradeId).toBe('TRD-0250');
        expect((await query(8, 0, { sort: 'AMOUNT_ASC' }))[0].tradeId).toBe('TRD-0001');
        await owner.query(
          "UPDATE trade SET status = CASE WHEN trade_id = 'TRD-0248' THEN 'CLOSED' ELSE 'FROZEN' END WHERE trade_id IN ('TRD-0248', 'TRD-0249')",
        );
        expect(
          (await query(8, 0, { status: 'COMPLETED' })).map(
            (trade: { tradeId: string }) => trade.tradeId,
          ),
        ).toEqual(['TRD-0248']);
        expect(
          (await query(8, 0, { status: 'DISPUTED' })).map(
            (trade: { tradeId: string }) => trade.tradeId,
          ),
        ).toEqual(['TRD-0249']);
        await owner.query(`
          INSERT INTO system_event (id, event_name, block_number, timestamp, tx_hash, log_index,
            transaction_index)
          SELECT 'system-' || n, 'GovernanceEpochAdvanced', n,
            '2026-12-02T00:00:00Z'::timestamptz + n * interval '1 day', '0x', 0, 0
          FROM generate_series(0, 2) n;
        `);
        const disputes = await run(tradeDisputesQuery, { tradeId: 'TRD-0250' });
        expect(disputes.trades[0].disputes).toEqual([]);
        expect(Date.parse(disputes.systemEvents[0].timestamp)).toBe(
          Date.parse('2026-12-04T00:00:00Z'),
        );
        await expect(reader.query('UPDATE trade SET paused = false')).rejects.toMatchObject({
          code: '42501',
        });
      } finally {
        await reader?.end();
        await owner.end();
      }
    });
  });
});
