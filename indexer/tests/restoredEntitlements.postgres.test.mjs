import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { dockerAvailable, withPostgresContainer } = require('../../shared-db/postgres-test-support');
const { loadIndexerMigrationManifest, runLockedIndexerMigration } = require('../migrate');
const database = 'cotsel_indexer';
const runtime = 'cotsel_indexer_app';
const reader = 'cotsel_indexer_reader';
const migrator = 'cotsel_indexer_migrator';

function psql(container, user, db, sql) {
  execFileSync(
    'docker',
    ['exec', '-i', container, 'psql', '-X', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1'],
    { input: sql },
  );
}

function provisionRoles(container) {
  psql(
    container,
    'postgres',
    'postgres',
    `
    CREATE ROLE ${runtime} LOGIN NOINHERIT PASSWORD 'fixture';
    CREATE ROLE ${reader} LOGIN NOINHERIT PASSWORD 'fixture';
    CREATE ROLE ${migrator} LOGIN NOINHERIT PASSWORD 'fixture';
    CREATE DATABASE unrelated_service;
    REVOKE ALL ON DATABASE unrelated_service FROM PUBLIC;
  `,
  );
}

function bootstrap(container) {
  const source = readFileSync(
    new URL('../../infra/terraform/staging-platform/database-bootstrap.tf', import.meta.url),
    'utf8',
  );
  const steps = [
    ...source.matchAll(
      /psql --dbname cotsel_indexer --set ON_ERROR_STOP=1 <<'?SQL'?\n([\s\S]*?)\n {4}SQL/g,
    ),
  ];
  assert.equal(steps.length, 2);
  for (const [index, step] of steps.entries()) {
    const sql = step[1]
      .replace(/^ {4}/gm, '')
      .replace(/\$\{indent\(4, file\("[^"]+\/indexer\/db\/projection-grants\.sql"\)\)\}/g, () =>
        readFileSync(new URL('../db/projection-grants.sql', import.meta.url), 'utf8'),
      );
    psql(container, index === 0 ? 'postgres' : migrator, database, sql);
  }
}

function connect(port, user, name = database) {
  return new pg.Pool({ host: '127.0.0.1', port, user, database: name, password: 'fixture' });
}

async function verifyAccess(port, seed = false) {
  const writer = connect(port, runtime);
  const graphql = connect(port, reader);
  try {
    if (seed) {
      await writer.query(`INSERT INTO overview_snapshot (
        id, total_trades, locked_trades, stage1_trades, stage2_trades, completed_trades,
        disputed_trades, cancelled_trades, last_processed_block, last_indexed_at
      ) VALUES ('singleton', 3, 1, 0, 0, 1, 0, 1, 4242, now())`);
    }
    const projection = await graphql.query(
      "SELECT total_trades, last_processed_block FROM overview_snapshot WHERE id = 'singleton'",
    );
    assert.deepEqual(projection.rows, [{ total_trades: 3, last_processed_block: '4242' }]);
    await writer.query('UPDATE trade SET paused = paused WHERE false');
    await writer.query('UPDATE squid_processor.status SET height = height WHERE false');
    await writer.query('SELECT checksum FROM migrations');
    await graphql.query('SELECT id FROM trade LIMIT 1');
    const denied = async (pool, sql) => assert.rejects(pool.query(sql), { code: '42501' }, sql);
    await denied(writer, 'UPDATE indexer_event_identity SET digest=digest WHERE false');
    await denied(writer, 'DELETE FROM indexer_quarantine_observation WHERE false');
    await denied(writer, 'DELETE FROM indexer_rebuild_hold WHERE false');
    await denied(writer, 'UPDATE indexer_rebuild_hold SET reason=reason WHERE false');
    await denied(writer, 'TRUNCATE indexer_rebuild_hold');
    await denied(writer, 'UPDATE indexer_quarantined_log SET data=data WHERE false');
    const { QuarantineStore } = require('../lib/quarantine');
    const custody = new QuarantineStore(writer);
    const owner = connect(port, migrator);
    const entry = {
      blockNumber: 42,
      blockHash: '0xab',
      txHash: '0xcd',
      transactionIndex: 1,
      logIndex: 2,
      contractAddress: '0xaa',
      topics: ['0xff'],
      data: '0x00',
      reason: 'UNDECODABLE',
      errorMessage: 'fixture',
      abiFingerprint: 'a'.repeat(64),
      eventName: null,
    };
    try {
      await custody.recordPoisonLog(entry);
      await assert.rejects(custody.resolve({ ...entry, note: 'runtime cannot release' }), {
        code: '42501',
      });
      await new QuarantineStore(owner).resolve({ ...entry, note: 'operator review' });
      assert.equal(await custody.countUnresolved(), 0);
      await custody.recordPoisonLog(entry);
      assert.equal(await custody.countUnresolved(), 1);
      // This release keeps the earlier quarantine code, which does not record observations.
      assert.equal(
        (await writer.query('SELECT count(*)::int AS n FROM indexer_quarantine_observation'))
          .rows[0].n,
        0,
      );
    } finally {
      await owner.end();
    }
    await denied(writer, 'UPDATE migrations SET name = name WHERE false');
    await denied(writer, 'DELETE FROM indexer_quarantined_log WHERE false');
    await denied(writer, 'DELETE FROM notification_outbox WHERE false');
    await denied(graphql, 'UPDATE trade SET paused = true WHERE false');
    for (const table of [
      'migrations',
      'squid_processor.status',
      'notification_outbox',
      'indexer_quarantined_log',
      'escrow_indexer_deployment',
      'future_internal',
      'indexer_event_identity',
      'indexer_quarantine_observation',
      'indexer_rebuild_hold',
    ]) {
      await denied(graphql, 'SELECT * FROM ' + table);
    }
    for (const pool of [writer, graphql]) {
      await denied(pool, 'CREATE TABLE public.unexpected (id int)');
      await denied(pool, 'ALTER TABLE trade ADD COLUMN unexpected int');
      await denied(pool, 'DROP TABLE trade');
    }
    for (const user of [runtime, reader]) {
      const other = connect(port, user, 'unrelated_service');
      try {
        await denied(other, 'SELECT 1');
      } finally {
        await other.end();
      }
    }
  } finally {
    await writer.end();
    await graphql.end();
  }
}

test(
  'indexer migration, bootstrap and restore preserve projection-only GraphQL access',
  {
    skip: !dockerAvailable,
    timeout: 120000,
  },
  async () => {
    await withPostgresContainer(async ({ containerName, port }) => {
      provisionRoles(containerName);
      psql(
        containerName,
        'postgres',
        'postgres',
        'CREATE DATABASE cotsel_indexer OWNER cotsel_indexer_migrator',
      );
      bootstrap(containerName);
      const pool = connect(port, migrator);
      try {
        const migrations = loadIndexerMigrationManifest(
          fileURLToPath(new URL('../db/migrations.json', import.meta.url)),
        );
        await pool.query(
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cotsel_indexer_reader',
        );
        await assert.rejects(
          runLockedIndexerMigration({
            pool,
            migrations,
            execute: async () => {
              await pool.query(
                'CREATE TABLE migrations (id serial PRIMARY KEY, timestamp bigint NOT NULL, name text NOT NULL)',
              );
              for (const migration of migrations) {
                const Migration = require(migration.absolutePath);
                await new Migration().up(pool);
                await pool.query('INSERT INTO migrations(timestamp, name) VALUES ($1, $2)', [
                  migration.version,
                  migration.typeormName,
                ]);
              }
              // Simulate a missing reader after the schema command committed.
              psql(
                containerName,
                'postgres',
                'postgres',
                'ALTER ROLE cotsel_indexer_reader RENAME TO offline_reader',
              );
            },
          }),
          /cotsel_indexer_reader/,
        );
        assert.equal(
          (await pool.query('SELECT count(checksum)::int AS n FROM migrations')).rows[0].n,
          migrations.length,
        );
        psql(
          containerName,
          'postgres',
          'postgres',
          "ALTER ROLE offline_reader RENAME TO cotsel_indexer_reader; ALTER ROLE cotsel_indexer_reader PASSWORD 'fixture'",
        );
        await runLockedIndexerMigration({ pool, migrations, execute: async () => {} });
        await pool.query('CREATE TABLE future_internal (id int)');
      } finally {
        await pool.end();
      }
      await verifyAccess(port, true);
      bootstrap(containerName);
      await verifyAccess(port);
      const dump = execFileSync('docker', [
        'exec',
        containerName,
        'pg_dump',
        '-U',
        'postgres',
        '-Fc',
        database,
      ]);
      await withPostgresContainer(async (restored) => {
        provisionRoles(restored.containerName);
        execFileSync(
          'docker',
          [
            'exec',
            '-i',
            restored.containerName,
            'pg_restore',
            '-U',
            'postgres',
            '--exit-on-error',
            '--create',
            '-d',
            'postgres',
          ],
          { input: dump },
        );
        await verifyAccess(restored.port);
      });
    });
  },
);

test(
  'the incident procedure isolates the old projection from both service roles',
  { skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ containerName, port }) => {
      provisionRoles(containerName);
      const incident = 'cotsel_indexer_incident_20261227';
      const admin = (sql) => psql(containerName, 'postgres', 'postgres', sql);
      admin('CREATE DATABASE cotsel_indexer OWNER cotsel_indexer_migrator');
      bootstrap(containerName);
      const runbook = readFileSync(
        new URL('../../docs/runbooks/indexer-poison-log-recovery.md', import.meta.url),
        'utf8',
      );
      const sql = runbook
        .split('## Recover from a deep reorganization')[1]
        .split('```sql')[1]
        .split('```')[0];
      admin(sql.replaceAll('<yyyymmdd>', '20261227'));
      admin('CREATE DATABASE cotsel_indexer OWNER cotsel_indexer_migrator');
      bootstrap(containerName);
      const verifier = readFileSync(
        new URL(
          '../../infra/terraform/staging-platform/database-entitlement-verification.tf',
          import.meta.url,
        ),
        'utf8',
      );
      const probe = verifier.match(
        /SELECT count\(\*\) FROM pg_database\s+WHERE starts_with[\s\S]*?;/,
      )[0];
      const owner = connect(port, migrator);
      try {
        assert.equal((await owner.query(probe)).rows[0].count, '0');
        admin('GRANT CONNECT ON DATABASE ' + incident + ' TO cotsel_indexer_app');
        assert.equal((await owner.query(probe)).rows[0].count, '1');
        admin('REVOKE CONNECT ON DATABASE ' + incident + ' FROM cotsel_indexer_app');
      } finally {
        await owner.end();
      }
      for (const user of [reader, runtime]) {
        const db = connect(port, user, incident);
        const replacement = connect(port, user);
        try {
          await assert.rejects(db.query('SELECT 1'), { code: '55000' });
          assert.equal(
            (
              await replacement.query(
                "SELECT has_database_privilege(current_user,$1,'CONNECT') AS allowed",
                [incident],
              )
            ).rows[0].allowed,
            false,
          );
        } finally {
          await db.end();
          await replacement.end();
        }
      }
    });
  },
);
