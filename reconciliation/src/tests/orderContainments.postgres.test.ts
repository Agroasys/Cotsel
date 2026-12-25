// Must come first: the database modules load src/config.ts on import.
import './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { readOrderContainment } from '@agroasys/shared-db/orderContainment';
import { serveOrderContainment } from '../containmentEvidenceHttp';
import { generateIncidentReference } from '../core/containment';
import { createOrderContainments } from '../database/orderContainments';
import {
  type AdminPool,
  approval,
  createAdminPool,
  dockerAvailable,
  RUNTIME_ROLE,
  scenarioRunner,
  withPostgresContainer,
} from './helpers/reconciliationPostgres';

/** A local PostgreSQL can stand in for the container. */
const localPort = Number(process.env.RECONCILIATION_TEST_POSTGRES_PORT ?? 0);
const order = {
  chainId: 31337,
  escrowAddress: `0x${'1'.repeat(40)}`,
  orderKey: `0x${'2'.repeat(64)}`,
};
const otherEscrow = { ...order, escrowAddress: `0x${'3'.repeat(40)}` };
const wrongAmount = {
  code: 'AMOUNT_MISMATCH' as const,
  message: 'Order settlement accounting does not reconcile',
  details: '{}',
};
const at = (number: number) => ({ number, hash: `0x${String(number).padStart(64, '0')}` });
const store = (pool: Pool) => createOrderContainments(pool, generateIncidentReference);

test(
  'incidents of version 2 orders',
  { timeout: 300_000, skip: !localPort && !dockerAvailable },
  async (t) => {
    const run = async ({ port }: { port: number }) => {
      const admin: AdminPool = await createAdminPool(port);
      try {
        await admin
          .query(`CREATE ROLE ${RUNTIME_ROLE} NOLOGIN`)
          .catch((error: { code?: string }) => assert.equal(error.code, '42710'));
        const scenario = scenarioRunner(t, port, admin, `order_${process.pid}`);

        await scenario('an incident stops one order in one escrow', async (pool) => {
          const containments = store(pool);
          const opened = await containments.contain(order, wrongAmount, at(10));
          assert.equal(
            (await containments.open(order))?.incident_reference,
            opened.incident_reference,
          );
          assert.equal(await containments.open(otherEscrow), null);
          assert.equal(await containments.open({ ...order, chainId: 1 }), null);
          const repeated = await containments.contain(order, wrongAmount, at(12));
          assert.equal(repeated.incident_reference, opened.incident_reference);
          assert.equal(repeated.findings.length, 2);
          assert.equal((await containments.listOpen()).length, 1);
        });

        await scenario('reviews that arrive together open one incident', async (pool) => {
          const containments = store(pool);
          const rows = await Promise.all(
            [1, 2, 3, 4].map((block) => containments.contain(order, wrongAmount, at(block))),
          );
          assert.equal(new Set(rows.map((row) => row.incident_reference)).size, 1);
          assert.equal((await containments.open(order))?.findings.length, 4);
        });

        await scenario('a clean review alone releases nothing', async (pool) => {
          const containments = store(pool);
          await containments.contain(order, wrongAmount, at(10));
          const release = async (evidence = approval()) =>
            containments.release((await containments.open(order))!, evidence);
          assert.equal(await release(), null);
          assert.equal(await containments.recordClean(order, at(9)), null, 'an older review');
          assert.equal(
            (await containments.recordClean(order, at(11)))?.state,
            'RECONCILED_PENDING_APPROVAL',
          );
          assert.notEqual(await containments.open(order), null);
          assert.equal(await release(), null, 'never paused');
          await assert.rejects(
            pool.query(
              `UPDATE reconcile_order_containments SET state='RELEASED', released_at=NOW()`,
            ),
          );
          await containments.contain(order, wrongAmount, at(12));
          await containments.recordPause(order, at(12));
          assert.equal(await release(), null, 'wrong again');
        });

        await scenario('one recovery releases one incident and keeps its history', async (pool) => {
          const containments = store(pool);
          const prepare = async (block: number) => {
            await containments.contain(order, wrongAmount, at(block));
            await containments.recordPause(order, at(block));
            await containments.recordClean(order, at(block + 1));
            return (await containments.open(order))!;
          };
          const first = await prepare(10);
          assert.equal((await containments.release(first, approval()))?.state, 'RELEASED');
          assert.equal(await containments.open(order), null);
          const second = await prepare(20);
          assert.equal(second.episode, 2);
          assert.notEqual(second.incident_reference, first.incident_reference);
          assert.equal(await containments.release(first, approval()), null);
          await assert.rejects(containments.release(second, approval()), /approval_tx_hash/);
          await assert.rejects(
            pool.query(`UPDATE reconcile_order_containments SET codes=ARRAY['x'] WHERE episode=1`),
            /immutable/,
          );
          await assert.rejects(pool.query('DELETE FROM reconcile_order_containments'), /immutable/);
        });

        await scenario('a new difference needs a new pause and a new decision', async (pool) => {
          const containments = store(pool);
          const current = async () => (await containments.open(order))!;
          await containments.contain(order, wrongAmount, at(10));
          await containments.recordPause(order, at(10));
          await containments.recordClean(order, at(11));
          const stale = await current();
          // The same review again says nothing new.
          assert.deepEqual(await containments.contain(order, wrongAmount, at(10)), stale);

          await containments.contain(order, wrongAmount, at(12));
          await containments.recordClean(order, at(13));
          assert.equal(await containments.release(await current(), approval()), null, 'old pause');
          assert.equal(await containments.recordPause(order, at(12)), null, 'an older review');
          await containments.recordPause(order, at(4310));
          assert.equal(
            await containments.release(await current(), approval()),
            null,
            'old unpause',
          );
          const later = approval({ blockNumber: 4320 });
          assert.equal(await containments.release(stale, later), null, 'read before the change');
          const row = await current();
          const answers = await Promise.all([
            containments.release(row, later),
            containments.release(row, later),
          ]);
          assert.deepEqual(answers.map((answer) => answer?.state ?? null).sort(), [
            'RELEASED',
            null,
          ]);
        });

        await scenario(
          'a finding that returns at the same block withdraws the clean review',
          async (pool) => {
            const containments = store(pool);
            await containments.contain(order, wrongAmount, at(10));
            await containments.recordPause(order, at(10));
            await containments.recordClean(order, at(10));
            const stale = (await containments.open(order))!;
            const again = await containments.contain(order, wrongAmount, at(10));
            assert.equal(again.state, 'CONTAINED');
            assert.equal(again.pause_observed_block, null);
            assert.equal(await containments.release(stale, approval()), null);
            // The incident already says so, so one more repeat adds nothing.
            assert.deepEqual(await containments.contain(order, wrongAmount, at(10)), again);
          },
        );

        await scenario('a clean review after the unpause does not withdraw it', async (pool) => {
          const containments = store(pool);
          await containments.contain(order, wrongAmount, at(10));
          await containments.recordPause(order, at(10));
          await containments.recordClean(order, at(4305));
          await containments.recordClean(order, at(4306));
          const row = (await containments.open(order))!;
          assert.equal((await containments.release(row, approval()))?.state, 'RELEASED');
        });

        await scenario('the service signs its answer for one order', async (pool) => {
          const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
          const signer = () => ({
            keyId: 'local',
            sign: async (bytes: Buffer) => sign('sha256', bytes, privateKey),
          });
          const challenge = 'c'.repeat(64);
          const ask = async (asked: typeof order) => {
            const { status, body } = await serveOrderContainment(
              pool,
              `/order-containments/${asked.chainId}/${asked.escrowAddress}/${asked.orderKey}`,
              new URLSearchParams({ challenge }),
              { signer },
            );
            assert.equal(status, 200);
            return readOrderContainment(body, asked, {
              challenge,
              publicKeys: new Map([['local', publicKey]]),
            });
          };
          assert.equal(await ask(order), null);
          const { incident_reference: incidentReference } = await store(pool).contain(
            order,
            wrongAmount,
            at(10),
          );
          assert.deepEqual(await ask(order), { incidentReference, state: 'CONTAINED' });
          assert.equal(await ask(otherEscrow), null);
          for (const [path, query] of [
            ['/order-containments/31337/0x1/0x2', { challenge }],
            [`/order-containments/31337/${order.escrowAddress}/${order.orderKey}`, {}],
          ] as const)
            assert.equal(
              (await serveOrderContainment(pool, path, new URLSearchParams(query), { signer }))
                .status,
              400,
            );
        });

        await scenario('another service sees no incident', async (pool) => {
          await store(pool).contain(order, wrongAmount, at(10));
          const client = await pool.connect();
          try {
            await client.query(`SET ROLE ${RUNTIME_ROLE}`);
            const count = async () =>
              (await client.query('SELECT 1 FROM reconcile_order_containments')).rowCount;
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
