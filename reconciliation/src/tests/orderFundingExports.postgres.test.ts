// Must come first: the database modules load src/config.ts on import.
import './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import type { Pool } from 'pg';
import { readFundingExport } from '../core/fundingExportStorage';
import type { OrderRunResult } from '../database/orderRuns';
import { reviewFundingExport, runOrderV2Reviews } from '../orderV2Daemon';
import type { readDeployment } from '../order-v2-coverage-cli';
import {
  exportKeys,
  fundingRecord,
  fundingScope,
  orderKeyOf,
  signedExport,
} from './helpers/fundingExport';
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
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const signer = { keyId: 'local', sign: async (bytes: Buffer) => sign('sha256', bytes, privateKey) };
const settings = {
  input: {
    deployment: { chainId: BigInt(fundingScope.chainId), escrow: fundingScope.escrowAddress },
    endpoints: [new URL('http://127.0.0.1:1'), new URL('http://localhost:1')],
  } as ReturnType<typeof readDeployment>,
  publicKeys: exportKeys,
  leaseTtlMs: 60_000,
  leaseHeartbeatMs: 30_000,
};
const reviewed: string[][] = [];
/** Stands in for the review on chain, which the contract tests prove. */
const review = async (_providers: unknown, _input: unknown, bindings: Record<string, unknown>) => {
  reviewed.push(Object.keys(bindings));
  return {
    coverageComplete: true,
    codehash: orderKeyOf('4'),
    deploymentBlock: 1,
    checkpoint: { number: 10, hash: orderKeyOf('3') },
    checkpointAt: new Date().toISOString(),
    treasuryAccrued: '0',
    orders: Object.keys(bindings).map((orderKey) => ({ orderKey, result: 'reconciled' as const })),
    gaps: [],
  } satisfies OrderRunResult;
};
const run = (pool: Pool, body: string, how = review) =>
  reviewFundingExport(pool, signer, settings, { body, version: 'v1' }, how);
const refused = (work: Promise<unknown>, code: string) =>
  assert.rejects(work, (error: { code?: string }) => error.code === code);
const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);
const [a, b] = ['a', 'b'].map((digit) => fundingRecord(orderKeyOf(digit)));
const idOf = (body: string) =>
  (JSON.parse((JSON.parse(body) as { manifest: string }).manifest) as { exportId: string })
    .exportId;

test('exports that were accepted before', { skip: !localPort && !dockerAvailable }, async (t) => {
  const suite = async ({ port }: { port: number }) => {
    const admin: AdminPool = await createAdminPool(port);
    t.beforeEach(() => reviewed.splice(0));
    try {
      await admin
        .query(`CREATE ROLE ${RUNTIME_ROLE} NOLOGIN`)
        .catch((error: { code?: string }) => assert.equal(error.code, '42710'));
      const scenario = scenarioRunner(t, port, admin, `funding_export_${process.pid}`);

      await scenario('one finished run for each export, and the run names it', async (pool) => {
        const body = signedExport({ records: [a] });
        const manifest = await run(pool, body);
        assert.equal(manifest?.fundingExport.exportId, idOf(body));
        assert.equal(manifest?.fundingExport.version, 'v1');
        assert.equal(await run(pool, body), null);
        assert.equal(reviewed.length, 1);
        await assert.rejects(
          pool.query(
            `INSERT INTO reconcile_order_runs SELECT (jsonb_populate_record(r, jsonb_build_object(
               'run_key', 'second', 'manifest', jsonb_set(manifest, '{runKey}', '"second"')))).*
             FROM reconcile_order_runs r`,
          ),
          /uq_reconcile_order_runs_export/,
        );
      });

      await scenario('a failed run is repeated with the same export', async (pool) => {
        const body = signedExport({ records: [a] });
        const outage = async () => {
          throw Object.assign(new Error('no answer'), { code: 'TIMEOUT' });
        };
        await assert.rejects(run(pool, body, outage), /no answer/);
        assert.ok(await run(pool, body));
        const { rows } = await pool.query(
          'SELECT status, export_id FROM reconcile_order_runs ORDER BY started_at',
        );
        assert.deepEqual(rows, [
          { status: 'FAILED', export_id: idOf(body) },
          { status: 'COMPLETED', export_id: idOf(body) },
        ]);
      });

      await scenario('an older export is refused, a newer one with more is not', async (pool) => {
        const old = signedExport({ records: [a], cutoff: secondsAgo(200) });
        assert.ok(await run(pool, old));
        assert.ok(await run(pool, signedExport({ records: [a, b], cutoff: secondsAgo(100) })));
        await refused(run(pool, old), 'EXPORT_REPLAYED');
        const between = signedExport({ records: [a, b], cutoff: secondsAgo(150) });
        await refused(run(pool, between), 'EXPORT_REPLAYED');
        assert.deepEqual(reviewed, [[a.orderKey], [a.orderKey, b.orderKey]]);
      });

      await scenario('the same identity with other contents is refused', async (pool) => {
        const cutoff = secondsAgo(60);
        const body = signedExport({ records: [a], cutoff });
        assert.ok(await run(pool, body));
        const manifest = { exportId: idOf(body) };
        await refused(
          run(pool, signedExport({ records: [a, b], cutoff, manifest })),
          'EXPORT_CONTRADICTORY',
        );
        await refused(
          run(pool, signedExport({ records: [a], cutoff: secondsAgo(30), manifest })),
          'EXPORT_CONTRADICTORY',
        );
      });

      await scenario('an order never disappears and never changes', async (pool) => {
        assert.ok(await run(pool, signedExport({ records: [a, b], cutoff: secondsAgo(200) })));
        for (const cutoff of [secondsAgo(150), secondsAgo(100)]) {
          await refused(run(pool, signedExport({ records: [a], cutoff })), 'EXPORT_ORDER_REMOVED');
          await refused(
            run(pool, signedExport({ records: [a, { ...b, platformFees: '41' }], cutoff })),
            'EXPORT_ORDER_CHANGED',
          );
        }
        const { rows } = await pool.query(
          'SELECT count(*)::int AS exports FROM reconcile_order_funding_exports',
        );
        assert.deepEqual(rows, [{ exports: 1 }]);
        assert.ok(await run(pool, signedExport({ records: [a, b], cutoff: secondsAgo(50) })));
      });

      await scenario('two workers with one export give one finished run', async (pool) => {
        const body = signedExport({ records: [a] });
        const results = await Promise.allSettled([run(pool, body), run(pool, body)]);
        const signed = results.filter((one) => one.status === 'fulfilled' && one.value);
        assert.equal(signed.length, 1);
        const { rows } = await pool.query(
          `SELECT count(*)::int AS finished FROM reconcile_order_runs WHERE status = 'COMPLETED'`,
        );
        assert.deepEqual(rows, [{ finished: 1 }]);
      });

      await scenario(
        'the history cannot change, and other services do not see it',
        async (pool) => {
          await run(pool, signedExport({ records: [a] }));
          for (const table of [
            'reconcile_order_funding_exports',
            'reconcile_order_funding_records',
          ])
            for (const change of [`UPDATE ${table} SET chain_id = 1`, `DELETE FROM ${table}`])
              await assert.rejects(pool.query(change), /order funding history is immutable/);
          const client = await pool.connect();
          try {
            await client.query(`SET ROLE ${RUNTIME_ROLE}`);
            const count = async () =>
              (await client.query('SELECT 1 FROM reconcile_order_funding_records')).rowCount;
            assert.equal(await count(), 1);
            await client.query(`SET app.service_name='gateway'`);
            assert.equal(await count(), 0);
          } finally {
            client.release(true);
          }
        },
      );
    } finally {
      await admin.end();
    }
  };
  await (localPort ? suite({ port: localPort }) : withPostgresContainer(suite));
});

test('the storage reader takes the newest version and refuses storage without versions', async (t) => {
  const versions = ['first', 'second'];
  let versioned = true;
  const server = createServer((request, response) => {
    assert.equal(
      new URL(request.url!, 'http://x').pathname,
      `/exports/order-v2-funding/31337/${fundingScope.escrowAddress}.json`,
    );
    if (versioned) response.setHeader('x-amz-version-id', String(versions.length));
    response.end(versions[versions.length - 1]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const storage = new S3Client({
    region: 'local',
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  t.after(() => storage.destroy());
  assert.deepEqual(await readFundingExport(storage, 'exports', fundingScope), {
    body: 'second',
    version: '2',
  });
  versioned = false;
  await assert.rejects(readFundingExport(storage, 'exports', fundingScope), /keeps no versions/);
});

test('the loop goes on after a failure, never overlaps, and ends when it is stopped', async () => {
  const stop = new AbortController();
  let calls = 0;
  let active = 0;
  await runOrderV2Reviews(
    async () => {
      calls += 1;
      active += 1;
      assert.equal(active, 1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (calls === 3) stop.abort();
      throw new Error('no export');
    },
    stop.signal,
    1,
  );
  assert.equal(calls, 3);
});
