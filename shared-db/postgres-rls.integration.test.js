'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const { createServicePool } = require('./index');
const { runVersionedMigrations } = require('./migrate');
const {
  createAdminPool,
  dockerAvailable,
  runSql,
  withPostgresContainer,
} = require('./postgres-test-support');

const RECONCILIATION_MANIFEST_PATH = path.resolve(
  __dirname,
  '../reconciliation/src/database/migrations.json',
);

function declaredReconciliationMigrations() {
  return JSON.parse(fs.readFileSync(RECONCILIATION_MANIFEST_PATH, 'utf8')).migrations.length;
}

test(
  'runtime roles only reach service tables when grants and app.service_name both match',
  { timeout: 120000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const adminPool = await createAdminPool(port);

      try {
        await runSql(adminPool, 'CREATE DATABASE service_db');
        await runSql(
          adminPool,
          "CREATE ROLE reconciliation_runtime LOGIN PASSWORD 'runtime-pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
        );
        await runSql(
          adminPool,
          "CREATE ROLE reconciliation_migrator LOGIN PASSWORD 'migration-pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
        );
        await runSql(
          adminPool,
          "CREATE ROLE unrelated_runtime LOGIN PASSWORD 'other-pass' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT",
        );
        await runSql(adminPool, 'GRANT CONNECT ON DATABASE service_db TO reconciliation_runtime');
        await runSql(adminPool, 'GRANT CONNECT ON DATABASE service_db TO reconciliation_migrator');
        await runSql(adminPool, 'GRANT CONNECT ON DATABASE service_db TO unrelated_runtime');

        const adminServiceDbPool = new Pool({
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'postgres',
          password: 'postgres',
        });

        try {
          await runSql(adminServiceDbPool, 'REVOKE CREATE ON SCHEMA public FROM PUBLIC');
          await runSql(
            adminServiceDbPool,
            'GRANT USAGE ON SCHEMA public TO reconciliation_runtime',
          );
          await runSql(adminServiceDbPool, 'GRANT USAGE ON SCHEMA public TO unrelated_runtime');
          await runSql(
            adminServiceDbPool,
            'GRANT USAGE, CREATE ON SCHEMA public TO reconciliation_migrator',
          );
        } finally {
          await adminServiceDbPool.end();
        }

        const migrationPool = createServicePool({
          serviceName: 'reconciliation',
          connectionRole: 'migration',
          runtimeDbUser: 'reconciliation_runtime',
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'reconciliation_migrator',
          password: 'migration-pass',
          max: 1,
        });

        try {
          const migrationResult = await runVersionedMigrations({
            pool: migrationPool,
            serviceName: 'reconciliation',
            manifestPath: RECONCILIATION_MANIFEST_PATH,
            runtimeDbUser: 'reconciliation_runtime',
          });
          // The whole declared chain applies on a fresh database. Derived from
          // the manifest so adding a migration does not silently weaken this
          // into "some migrations applied".
          assert.equal(migrationResult.applied.length, declaredReconciliationMigrations());
          const replayResult = await runVersionedMigrations({
            pool: migrationPool,
            serviceName: 'reconciliation',
            manifestPath: RECONCILIATION_MANIFEST_PATH,
            runtimeDbUser: 'reconciliation_runtime',
          });
          assert.equal(replayResult.applied.length, 0);
        } finally {
          await migrationPool.end();
        }

        const runtimePool = createServicePool({
          serviceName: 'reconciliation',
          connectionRole: 'runtime',
          runtimeDbUser: 'reconciliation_runtime',
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'reconciliation_runtime',
          password: 'runtime-pass',
          max: 1,
        });

        try {
          await runSql(
            runtimePool,
            "INSERT INTO reconcile_runs (run_key, mode, status) VALUES ('run-1', 'once', 'completed')",
          );
          const result = await runSql(runtimePool, 'SELECT run_key FROM reconcile_runs');
          assert.deepEqual(
            result.rows.map((row) => row.run_key),
            ['run-1'],
          );
          await assert.rejects(
            () => runSql(runtimePool, 'CREATE TABLE runtime_ddl_must_fail (id INTEGER)'),
            /permission denied/i,
          );
        } finally {
          await runtimePool.end();
        }

        const wrongServicePool = createServicePool({
          serviceName: 'gateway',
          connectionRole: 'runtime',
          runtimeDbUser: 'reconciliation_runtime',
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'reconciliation_runtime',
          password: 'runtime-pass',
          max: 1,
        });

        try {
          const filteredResult = await runSql(
            wrongServicePool,
            'SELECT run_key FROM reconcile_runs',
          );
          assert.equal(filteredResult.rowCount, 0);
          await assert.rejects(
            () =>
              runSql(
                wrongServicePool,
                "INSERT INTO reconcile_runs (run_key, mode, status) VALUES ('run-2', 'once', 'completed')",
              ),
            /row-level security policy/i,
          );
          const blockedUpdate = await runSql(
            wrongServicePool,
            "UPDATE reconcile_runs SET status = 'failed' WHERE run_key = 'run-1'",
          );
          assert.equal(blockedUpdate.rowCount, 0);

          const blockedDelete = await runSql(
            wrongServicePool,
            "DELETE FROM reconcile_runs WHERE run_key = 'run-1'",
          );
          assert.equal(blockedDelete.rowCount, 0);
        } finally {
          await wrongServicePool.end();
        }

        const missingServicePool = new Pool({
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'reconciliation_runtime',
          password: 'runtime-pass',
        });

        try {
          const filteredResult = await runSql(
            missingServicePool,
            'SELECT run_key FROM reconcile_runs',
          );
          assert.equal(filteredResult.rowCount, 0);
          await assert.rejects(
            () =>
              runSql(
                missingServicePool,
                "INSERT INTO reconcile_runs (run_key, mode, status) VALUES ('run-3', 'once', 'completed')",
              ),
            /row-level security policy/i,
          );
          const blockedUpdate = await runSql(
            missingServicePool,
            "UPDATE reconcile_runs SET status = 'failed' WHERE run_key = 'run-1'",
          );
          assert.equal(blockedUpdate.rowCount, 0);
        } finally {
          await missingServicePool.end();
        }

        const unrelatedPool = createServicePool({
          serviceName: 'reconciliation',
          connectionRole: 'runtime',
          runtimeDbUser: 'unrelated_runtime',
          host: '127.0.0.1',
          port,
          database: 'service_db',
          user: 'unrelated_runtime',
          password: 'other-pass',
          max: 1,
        });

        try {
          await assert.rejects(
            () => runSql(unrelatedPool, 'SELECT run_key FROM reconcile_runs'),
            /permission denied/i,
          );
        } finally {
          await unrelatedPool.end();
        }
      } finally {
        await adminPool.end();
      }
    });
  },
);

test(
  'gateway nonce reservations and events require the gateway session even with runtime grants',
  { timeout: 120000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const admin = await createAdminPool(port);
      const config = {
        host: '127.0.0.1',
        port,
        database: 'postgres',
        user: 'gateway_runtime',
        password: 'runtime-pass',
        max: 1,
      };
      const runtime = createServicePool({
        ...config,
        serviceName: 'gateway',
        connectionRole: 'runtime',
        runtimeDbUser: config.user,
      });
      const insert = `INSERT INTO gasless_nonce_reservations (
        reservation_id, chain_id, signer_address, transaction_nonce, request_id,
        application_request_id, resource_type, resource_id, operation, intent_hash,
        reservation_status, lease_token, lease_expires_at
      ) VALUES (gen_random_uuid(), 84532, '0x'||repeat('a',40), $1, 'request', 'application',
        'settlement_handoff', 'handoff', 'create_trade', '0x'||repeat('b',64),
        'reserved', gen_random_uuid(), NOW()+interval '1 minute') RETURNING reservation_id`;
      const event = `INSERT INTO gasless_nonce_reservation_events
        (reservation_id, reservation_status, recovery_count) VALUES ($1,'reserved',0)`;
      try {
        await admin.query("CREATE ROLE gateway_runtime LOGIN PASSWORD 'runtime-pass' NOINHERIT");
        await runVersionedMigrations({
          pool: admin,
          serviceName: 'gateway',
          runtimeDbUser: config.user,
          manifestPath: path.resolve(__dirname, '../gateway/src/database/migrations.json'),
        });
        const { reservation_id } = (await runtime.query(insert, [1])).rows[0];
        await runtime.query(event, [reservation_id]);
        for (const options of [undefined, '-c app.service_name=oracle']) {
          const denied = new Pool({ ...config, options });
          try {
            for (const table of [
              'gasless_nonce_reservations',
              'gasless_nonce_reservation_events',
            ]) {
              assert.equal((await runtime.query('SELECT * FROM ' + table)).rowCount, 1);
              assert.equal((await denied.query('SELECT * FROM ' + table)).rowCount, 0);
            }
            assert.equal(
              (await denied.query('UPDATE gasless_nonce_reservations SET recovery_count=1'))
                .rowCount,
              0,
            );
            await assert.rejects(denied.query(insert, [2]), { code: '42501' });
            await assert.rejects(denied.query(event, [reservation_id]), { code: '42501' });
          } finally {
            await denied.end();
          }
        }
        const forced =
          await admin.query(`SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
          AND relkind='r' AND relname <> 'cotsel_schema_migrations'
          AND NOT (relrowsecurity AND relforcerowsecurity)`);
        assert.deepEqual(forced.rows, []);
      } finally {
        await runtime.end();
        await admin.end();
      }
    });
  },
);
