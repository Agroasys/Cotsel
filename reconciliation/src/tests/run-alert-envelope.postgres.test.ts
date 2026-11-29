import './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Pool } from 'pg';
import {
  enqueueRunAlert,
  markRunAlertDispatched,
  readPendingRunAlerts,
  recordRunAlertFailure,
} from '../database/alertOutbox';
import {
  amountDrift,
  claimOrThrow,
  createAdminPool,
  dockerAvailable,
  RUNTIME_ROLE,
  scenarioRunner,
  withPostgresContainer,
} from './helpers/reconciliationPostgres';

test(
  'run alert envelopes follow the transaction and survive dispatch retries',
  {
    timeout: 180_000,
    skip: !dockerAvailable,
  },
  async (t) => {
    await withPostgresContainer(async ({ port }: { port: number }) => {
      const admin = await createAdminPool(port);
      try {
        await admin.query(`CREATE ROLE ${RUNTIME_ROLE} LOGIN PASSWORD 'local-test-only'`);
        const scenario = scenarioRunner(t, port, admin, 'alert_envelope');
        await scenario('persists the registered envelope under the runtime role', async (owner) => {
          const run = await claimOrThrow(owner, 'fixture-owner');
          const { database } = (await owner.query('SELECT current_database() AS database')).rows[0];
          const connect = () =>
            new Pool({
              host: '127.0.0.1',
              port,
              database,
              user: RUNTIME_ROLE,
              password: 'local-test-only',
              options: '-c app.service_name=reconciliation',
            });
          const original = connect();
          const restarted = connect();
          try {
            const payload = { runKey: 'daemon-1', finding: amountDrift('7') };
            const input = {
              runId: run.row.id,
              runKey: payload.runKey,
              alert: { kind: 'CRITICAL_DRIFT', payload },
            } as const;
            const tx = await original.connect();
            try {
              await tx.query('BEGIN');
              await enqueueRunAlert(input, tx);
              assert.deepEqual(await readPendingRunAlerts(10, restarted), []);
              await tx.query('ROLLBACK');
            } finally {
              tx.release();
            }
            assert.deepEqual(await readPendingRunAlerts(10, restarted), []);

            await enqueueRunAlert(input, original);
            const [pending] = await readPendingRunAlerts(10, restarted);
            assert.deepEqual(pending.payload, payload);
            const readEnvelope = async () =>
              (
                await restarted.query('SELECT envelope FROM reconcile_alert_outbox WHERE id = $1', [
                  pending.id,
                ])
              ).rows[0].envelope;
            const envelope = await readEnvelope();
            assert.match(envelope.eventId, /^[0-9a-f-]{36}$/u);
            assert.ok(Number.isFinite(Date.parse(envelope.occurredAt)));
            assert.deepEqual(envelope, {
              eventId: envelope.eventId,
              type: 'cotsel.reconciliation-alert-intent',
              schemaVersion: 'v1',
              producer: 'reconciliation',
              settlementId: '7',
              orderingKey: 'reconciliation:trade:7',
              occurredAt: envelope.occurredAt,
              payload: { runKey: 'daemon-1', kind: 'CRITICAL_DRIFT', payload },
            });

            await recordRunAlertFailure(pending.id, 'fixture delivery failure', original);
            const [retry] = await readPendingRunAlerts(10, restarted);
            assert.equal(retry.dispatch_attempts, 1);
            assert.deepEqual(await readEnvelope(), envelope);
            await markRunAlertDispatched(retry.id, restarted);
            assert.deepEqual(await readPendingRunAlerts(10, original), []);
            assert.deepEqual(await readEnvelope(), envelope);
            await assert.rejects(
              restarted.query('UPDATE reconcile_alert_outbox SET envelope = NULL WHERE id = $1', [
                pending.id,
              ]),
              { code: '23514' },
            );
            const legacy = await original.query(
              `INSERT INTO reconcile_alert_outbox (run_id, run_key, kind, payload)
               VALUES ($1, $2, 'CRITICAL_DRIFT', $3::jsonb) RETURNING envelope`,
              [input.runId, input.runKey, JSON.stringify(payload)],
            );
            assert.equal(legacy.rows[0].envelope, null);
            const [legacyPending] = await readPendingRunAlerts(10, restarted);
            assert.deepEqual(legacyPending.payload, payload);
          } finally {
            await original.end();
            await restarted.end();
          }
        });
      } finally {
        await admin.end();
      }
    });
  },
);
