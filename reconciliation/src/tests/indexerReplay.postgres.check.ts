/** SPDX-License-Identifier: Apache-2.0 */
import { BASE_TEST_ENV } from './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { Pool } from 'pg';
import { Interface } from 'ethers';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { TradeStatus } from '@agroasys/sdk';
import { readFinancialCoverage } from '../core/financialCoverage';

/* eslint-disable @typescript-eslint/no-require-imports */
const { withPostgresContainer } = require('../../../shared-db/postgres-test-support');
const { contractInterface } = require('../../../indexer/lib/abi') as {
  contractInterface: Interface;
};
const { loadIndexerMigrationManifest } = require('../../../indexer/migrate');
/* eslint-enable @typescript-eslint/no-require-imports */

// Real projection and reconciliation stores. Only the chain and GraphQL transport are fixtures.
test(
  'a missing projection beyond 1000 holds financial coverage until replay, a clean cycle and approval',
  { timeout: 180000 },
  async (t) => {
    await withPostgresContainer(async ({ port }: { port: number }) => {
      Object.assign(process.env, BASE_TEST_ENV, {
        DB_NAME: 'postgres',
        DB_PORT: String(port),
        RECONCILIATION_MAX_TRADES_PER_RUN: '1000',
        RECONCILIATION_BATCH_SIZE: '100',
        RECONCILIATION_INDEXER_ENUMERATION_PAGE_SIZE: '200',
        RECONCILIATION_INDEXER_ENUMERATION_LIMIT: '2000',
      });
      const cfg = { host: '127.0.0.1', port, user: 'postgres', password: 'postgres' };
      const db = new Pool({
        ...cfg,
        database: 'postgres',
        options: '-c app.service_name=reconciliation',
      });
      const indexer = new Pool({ ...cfg, database: 'projection' });
      const root = path.resolve(__dirname, '../../..');
      const { closeConnection } = await import('../database/connection');
      try {
        await runVersionedMigrations({
          pool: db,
          serviceName: 'reconciliation',
          manifestPath: path.resolve(__dirname, '../database/migrations.json'),
          runtimeDbUser: 'postgres',
        });
        await db.query('CREATE DATABASE projection');
        for (const migration of loadIndexerMigrationManifest(
          path.join(root, 'indexer/db/migrations.json'),
        )) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const Migration = require(migration.absolutePath);
          await new Migration().up(indexer);
        }
        const buyer = '0x' + '1'.repeat(40),
          supplier = '0x' + '2'.repeat(40),
          hash = '0x' + 'ab'.repeat(32);
        const createdAt = new Date('2026-09-01T00:00:00Z');
        const address = BASE_TEST_ENV.ESCROW_ADDRESS;
        const logs = Array.from({ length: 1003 }, (_, id) => ({
          ...contractInterface.encodeEventLog(contractInterface.getEvent('TradeLocked')!, [
            id,
            buyer,
            supplier,
            1000000,
            0,
            0,
            600000,
            400000,
            hash,
          ]),
          address,
          logIndex: id,
          transactionIndex: id,
          transactionHash: '0x' + id.toString(16).padStart(64, '0'),
        }));
        const height = 4242;
        const project = (missing: boolean) =>
          execFileSync(
            process.execPath,
            [path.join(root, 'scripts/tests/helpers/projectCohortIndexer.cjs')],
            {
              env: {
                ...process.env,
                COTSEL_ENVIRONMENT: 'local',
                DB_NAME: 'projection',
                CONTRACT_ADDRESS: address,
                START_BLOCK: '0',
                RATE_LIMIT: '1',
                FINALITY_CONFIRMATION_BLOCKS: '1',
                RPC_ENDPOINT: 'http://127.0.0.1:18545',
              },
              input: JSON.stringify({
                blocks: [
                  {
                    header: { height: 4242, hash, timestamp: createdAt.getTime() },
                    logs: missing ? logs.filter((l) => l.logIndex !== 1001) : logs,
                  },
                ],
              }),
            },
          );
        const { OnchainClient } = await import('../blockchain/client');
        const { EscrowGovernanceReader } = await import('../blockchain/escrowGovernance');
        const { ReconciliationService } = await import('../core/reconciler');
        const { getContainment } = await import('../database/containments');
        const { approval, releaseCurrentContainment } =
          await import('./helpers/reconciliationPostgres');
        t.mock.method(EscrowGovernanceReader.prototype, 'isTradePaused', async () => true);
        t.mock.method(OnchainClient.prototype, 'resolveBoundary', async () => ({
          blockNumber: height,
          blockHash: hash,
          tag: 'finalized',
          chainTradeCounter: 1003n,
          indexerProcessedBlock: height,
          finalityBlockNumber: height,
          indexerAhead: false,
        }));
        t.mock.method(OnchainClient.prototype, 'getTrade', async (tradeId: string) => ({
          tradeId,
          buyer,
          supplier,
          status: TradeStatus.LOCKED,
          totalAmountLocked: 1000000n,
          logisticsAmount: 0n,
          platformFeesAmount: 0n,
          supplierFirstTranche: 600000n,
          supplierSecondTranche: 400000n,
          ricardianHash: hash,
          createdAt,
        }));
        t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
          const { query, variables: v } = JSON.parse(String(init.body));
          let data;
          if (query.includes('ReconciliationIndexerProcessedBlock'))
            data = { overviewSnapshots: [{ lastProcessedBlock: String(height) }] };
          else if (query.includes('ReconciliationTradeIdUpperBound'))
            data = {
              tradeIds: (await indexer.query('SELECT id FROM trade ORDER BY id DESC LIMIT 1')).rows,
            };
          else if (query.includes('ReconciliationTradeCount'))
            data = {
              tradesConnection: {
                totalCount: (await indexer.query('SELECT count(*)::int n FROM trade')).rows[0].n,
              },
            };
          else if (query.includes('ReconciliationTradeIdsPage'))
            data = {
              tradeIds: (
                await indexer.query(
                  'SELECT id,trade_id::text AS "tradeId" FROM trade WHERE id>$1 AND id<=$2 ORDER BY id LIMIT $3',
                  [v.afterId, v.throughId, v.limit],
                )
              ).rows,
            };
          else if (query.includes('ReconciliationTradesByIds'))
            data = {
              trades: (
                await indexer.query(
                  `SELECT trade_id::text AS "tradeId",buyer,supplier,status,total_amount_locked AS "totalAmountLocked",logistics_amount AS "logisticsAmount",platform_fees_amount AS "platformFeesAmount",platform_fee_net_amount AS "platformFeeNetAmount",settlement_support_fee_amount AS "settlementSupportFeeAmount",supplier_first_tranche AS "supplierFirstTranche",supplier_second_tranche AS "supplierSecondTranche",ricardian_hash AS "ricardianHash",created_at AS "createdAt",arrival_timestamp AS "arrivalTimestamp" FROM trade WHERE id=ANY($1)`,
                  [v.tradeIds],
                )
              ).rows,
            };
          else throw new Error('Unexpected GraphQL operation');
          return Response.json({ data });
        });
        const service = new ReconciliationService();
        let n = 0;
        const run = () => service.reconcileOnce('ONCE', 'backfill-' + ++n);
        const held = async () => getContainment('1001', db);
        const evidence = () =>
          readFinancialCoverage(db, '1001', String(height), 60000, new Date(Date.now() + 1000));
        project(true);
        for (let i = 0; i < 4 && !(await held()); i++)
          assert.equal((await run()).coverage?.complete, false);
        assert.equal((await held())?.state, 'CONTAINED');
        assert.equal(await evidence(), null);
        project(false);
        assert.equal((await indexer.query('SELECT count(*)::int AS n FROM trade')).rows[0].n, 1003);
        assert.equal(
          (
            await indexer.query('SELECT total_trades FROM overview_snapshot')
          ).rows[0].total_trades.toString(),
          '1003',
        );
        for (let i = 0; i < 6 && (await held())?.state === 'CONTAINED'; i++) await run();
        const clean = await held();
        assert.equal(clean?.state, 'RECONCILED_PENDING_APPROVAL');
        assert.equal(await evidence(), null);
        const approved = approval({
          tradeId: '1001',
          chainId: 31337,
          contractAddress: address,
          incidentRef: clean!.incident_reference,
          blockNumber: height + 1,
        });
        assert.equal((await releaseCurrentContainment(db, '1001', approved))?.state, 'RELEASED');
        assert.equal((await evidence())?.runKey, clean!.cleared_run_key);
      } finally {
        await closeConnection();
        await indexer.end();
        await db.end();
      }
    });
  },
);
