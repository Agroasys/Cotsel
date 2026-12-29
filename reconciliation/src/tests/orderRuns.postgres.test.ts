// Must come first: the database modules load src/config.ts on import.
import './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { verifyOrderRun, type OrderRunRow } from '@agroasys/shared-db/orderRunEvidence';
import { generateIncidentReference } from '../core/containment';
import { createOrderContainments } from '../database/orderContainments';
import { createOrderRuns, type OrderRunResult } from '../database/orderRuns';
import { acceptFundingExport } from '../database/orderFundingExports';
import { verifyFundingExport } from '../core/orderFundingExport';
import { recordRun } from '../order-v2-run-cli';
import { exportKeys, signedExport } from './helpers/fundingExport';
import {
  type AdminPool,
  createAdminPool,
  dockerAvailable,
  RUNTIME_ROLE,
  scenarioRunner,
  withPostgresContainer,
} from './helpers/reconciliationPostgres';

/** A local PostgreSQL can stand in for the container. */
const localPort = Number(process.env.RECONCILIATION_TEST_POSTGRES_PORT ?? 0);
const deployment = { chainId: 31337, escrowAddress: `0x${'1'.repeat(40)}` };
const codehash = `0x${'4'.repeat(64)}`;
const orderKey = `0x${'2'.repeat(64)}`;
const checkpoint = { number: 10, hash: `0x${'3'.repeat(64)}` };
const result: OrderRunResult = {
  coverageComplete: true,
  codehash,
  deploymentBlock: 1,
  checkpoint,
  checkpointAt: '2026-12-28T12:00:00.000Z',
  treasuryAccrued: '0',
  orders: [{ orderKey, result: 'reconciled' }],
  gaps: [],
};
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const keys = new Map([['local', publicKey]]);
const signer = { keyId: 'local', sign: async (bytes: Buffer) => sign('sha256', bytes, privateKey) };
const lease = { leaseTtlMs: 60_000, leaseHeartbeatMs: 30_000 };
/** A run needs an accepted export of the application, and each finished run its own. */
async function scoped(pool: Pool, one = deployment) {
  const manifest = { chainId: String(one.chainId) };
  const given = verifyFundingExport(signedExport({ manifest }), exportKeys, one, new Date());
  await acceptFundingExport(pool, one, given, 'version-1');
  return { ...one, fundingExport: { ...given.evidence, version: 'version-1' } };
}
const rowsOf = async (pool: Pool) =>
  (
    await pool.query<OrderRunRow & { status: string; failure: string | null }>(
      'SELECT * FROM reconcile_order_runs ORDER BY started_at',
    )
  ).rows;
const expire = (pool: Pool) =>
  pool.query(`UPDATE reconcile_order_runs SET lease_expires_at = NOW() - interval '1 second'`);

test(
  'reviews of a whole version 2 deployment',
  { timeout: 300_000, skip: !localPort && !dockerAvailable },
  async (t) => {
    const run = async ({ port }: { port: number }) => {
      const admin: AdminPool = await createAdminPool(port);
      try {
        await admin
          .query(`CREATE ROLE ${RUNTIME_ROLE} NOLOGIN`)
          .catch((error: { code?: string }) => assert.equal(error.code, '42710'));
        const scenario = scenarioRunner(t, port, admin, `order_run_${process.pid}`);

        await scenario('a finished run is signed and names the open incidents', async (pool) => {
          await createOrderContainments(pool, generateIncidentReference).contain(
            { ...deployment, orderKey },
            { code: 'AMOUNT_MISMATCH', message: 'differs', details: '{}' },
            checkpoint,
          );
          const scope = await scoped(pool);
          const manifest = await recordRun(
            scope,
            async () => result,
            createOrderRuns(pool),
            signer,
            lease,
          );
          assert.deepEqual(manifest.containedOrders, [orderKey]);
          assert.deepEqual(manifest.fundingExport, scope.fundingExport);
          const [stored] = await rowsOf(pool);
          assert.deepEqual(verifyOrderRun(stored, keys, { ...deployment, codehash }), {
            ok: true,
            manifest,
          });
          assert.equal((await pool.query('SELECT 1 FROM reconcile_runs')).rowCount, 0);
        });

        await scenario('one worker at a time, and a dead one is replaced', async (pool) => {
          const runs = createOrderRuns(pool);
          const scope = await scoped(pool);
          const { fundingExport } = scope;
          const elsewhere = await scoped(pool, { ...deployment, chainId: 1 });
          const first = await runs.start(scope, 'a', 60_000);
          assert.ok(first);
          assert.equal(await runs.start(scope, 'b', 60_000), null);
          assert.ok(await runs.start(elsewhere, 'b', 60_000));
          assert.equal(await runs.heartbeat(first, 'b', 60_000), false);
          assert.equal(await runs.heartbeat(first, 'a', 60_000), true);
          await expire(pool);
          assert.equal(await runs.heartbeat(first, 'a', 60_000), false);
          await assert.rejects(
            runs.complete(first, 'a', fundingExport, result, signer),
            /Another worker/,
          );
          const second = await runs.start(scope, 'b', 60_000);
          assert.ok(second && second !== first);
          await assert.rejects(
            runs.complete(first, 'a', fundingExport, result, signer),
            /Another worker/,
          );
          await assert.rejects(
            runs.complete(second, 'a', fundingExport, result, signer),
            /Another worker/,
          );
          await runs.complete(second, 'b', fundingExport, result, signer);
          const status = Object.fromEntries((await rowsOf(pool)).map((r) => [r.run_key, r.status]));
          assert.equal(status[first], 'ABANDONED');
          assert.equal(status[second], 'COMPLETED');
        });

        await scenario('a lease that ends while the result is signed', async (pool) => {
          const runs = createOrderRuns(pool);
          const slow = {
            keyId: 'local',
            sign: async (bytes: Buffer) => {
              await new Promise((resolve) => setTimeout(resolve, 400));
              return signer.sign(bytes);
            },
          };
          const scope = await scoped(pool);
          const runKey = (await runs.start(scope, 'a', 200)) ?? '';
          await assert.rejects(
            runs.complete(runKey, 'a', scope.fundingExport, result, slow),
            /lease of the run/,
          );
          assert.equal((await rowsOf(pool))[0].manifest, null);
        });

        await scenario('a failed review or signature publishes nothing', async (pool) => {
          const runs = createOrderRuns(pool);
          const scope = await scoped(pool);
          const secret = 'https://rpc.example/key-1234';
          const failed = async () => {
            throw Object.assign(new Error(`could not reach ${secret}`), { code: 'SERVER_ERROR' });
          };
          await assert.rejects(recordRun(scope, failed, runs, signer, lease), /reach/);
          const noKey = { keyId: 'local', sign: failed };
          await assert.rejects(recordRun(scope, async () => result, runs, noKey, lease));
          const rows = await rowsOf(pool);
          assert.deepEqual(
            rows.map(({ status, failure, manifest }) => [status, failure, manifest]),
            [
              ['FAILED', 'SERVER_ERROR', null],
              ['FAILED', 'SERVER_ERROR', null],
            ],
          );
        });

        await scenario('a finished run cannot change', async (pool) => {
          const scope = await scoped(pool);
          await recordRun(scope, async () => result, createOrderRuns(pool), signer, lease);
          for (const change of [
            `UPDATE reconcile_order_runs SET manifest = manifest || '{"coverageComplete": false}'`,
            `UPDATE reconcile_order_runs SET status = 'RUNNING'`,
            'UPDATE reconcile_order_runs SET export_id = NULL',
            'DELETE FROM reconcile_order_runs',
            'TRUNCATE reconcile_order_runs',
          ])
            await assert.rejects(pool.query(change), /order run history is immutable/);
        });

        await scenario('another service sees no run', async (pool) => {
          const scope = await scoped(pool);
          await recordRun(scope, async () => result, createOrderRuns(pool), signer, lease);
          const client = await pool.connect();
          try {
            await client.query(`SET ROLE ${RUNTIME_ROLE}`);
            const count = async () =>
              (await client.query('SELECT 1 FROM reconcile_order_runs')).rowCount;
            assert.equal(await count(), 1);
            await client.query(`SET app.service_name='gateway'`);
            assert.equal(await count(), 0);
          } finally {
            client.release(true);
          }
        });
      } finally {
        await admin.end();
      }
    };
    await (localPort ? run({ port: localPort }) : withPostgresContainer(run));
  },
);
