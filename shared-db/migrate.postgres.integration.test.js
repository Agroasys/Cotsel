'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Pool } = require('pg');
const { assertMigrationHistory, runVersionedMigrations, sha256 } = require('./migrate');
const { computePublicSchemaFingerprint } = require('./schema-fingerprint');
const {
  createAdminPool,
  dockerAvailable,
  withPostgresContainer,
} = require('./postgres-test-support');

function createMigrationFixture(
  sql,
  version,
  schemaChecksum,
  baseline = false,
  adoptExistingSchema = false,
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cotsel-postgres-migration-'));
  const migrationFile = `${version}.sql`;
  fs.writeFileSync(path.join(directory, migrationFile), sql);
  fs.writeFileSync(
    path.join(directory, 'migrations.json'),
    JSON.stringify({
      migrations: [
        {
          version,
          name: 'integration_test',
          file: migrationFile,
          sha256: sha256(sql),
          schema_sha256: schemaChecksum,
          baseline,
          adopt_existing_schema: adoptExistingSchema,
        },
      ],
    }),
  );
  return { directory, manifestPath: path.join(directory, 'migrations.json') };
}

async function fingerprintAfterSql(pool, sql) {
  await pool.query('BEGIN');
  try {
    await pool.query(sql);
    return await computePublicSchemaFingerprint(pool);
  } finally {
    await pool.query('ROLLBACK');
  }
}

test(
  'migration lock permits one owner and partial failure leaves no schema or ledger residue',
  { timeout: 120000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const firstPool = await createAdminPool(port);
      const secondPool = await createAdminPool(port);
      await firstPool.query(`CREATE ROLE cotsel_test_runtime LOGIN PASSWORD 'runtime-password'`);
      const runtimePool = new Pool({
        host: '127.0.0.1',
        port,
        database: 'postgres',
        user: 'cotsel_test_runtime',
        password: 'runtime-password',
      });
      const concurrentSql =
        'SELECT pg_sleep(0.5); CREATE TABLE concurrent_migration_proof (id INTEGER PRIMARY KEY);';
      const failureSql =
        'CREATE TABLE partial_migration_must_rollback (id INTEGER); SELECT missing_function();';
      const baselineSql = 'CREATE TABLE baseline_migration_proof (id INTEGER PRIMARY KEY);';
      const concurrentFixture = createMigrationFixture(
        concurrentSql,
        '202608310010',
        await fingerprintAfterSql(firstPool, concurrentSql),
      );
      const failureFixture = createMigrationFixture(failureSql, '202608310011', '0'.repeat(64));
      const baselineFixture = createMigrationFixture(
        baselineSql,
        '202608310001',
        await fingerprintAfterSql(firstPool, baselineSql),
        true,
      );

      try {
        await firstPool.query('CREATE VIEW legacy_application_view AS SELECT 1 AS value');
        await assert.rejects(
          runVersionedMigrations({
            pool: firstPool,
            serviceName: 'baseline-test',
            manifestPath: baselineFixture.manifestPath,
            runtimeDbUser: 'cotsel_test_runtime',
          }),
          /found relation legacy_application_view/,
        );
        const baselineResidue = await firstPool.query(
          `SELECT to_regclass('public.cotsel_schema_migrations') AS ledger`,
        );
        assert.equal(baselineResidue.rows[0].ledger, null);
        await firstPool.query('DROP VIEW legacy_application_view');

        const results = await Promise.all([
          runVersionedMigrations({
            pool: firstPool,
            serviceName: 'concurrency-test',
            manifestPath: concurrentFixture.manifestPath,
            runtimeDbUser: 'cotsel_test_runtime',
          }),
          runVersionedMigrations({
            pool: secondPool,
            serviceName: 'concurrency-test',
            manifestPath: concurrentFixture.manifestPath,
            runtimeDbUser: 'cotsel_test_runtime',
          }),
        ]);
        assert.equal(results[0].applied.length + results[1].applied.length, 1);

        const ledger = await firstPool.query(
          `SELECT COUNT(*)::integer AS count
           FROM cotsel_schema_migrations
           WHERE service_name = 'concurrency-test'`,
        );
        assert.equal(ledger.rows[0].count, 1);
        await assertMigrationHistory({
          pool: runtimePool,
          serviceName: 'concurrency-test',
          manifestPath: concurrentFixture.manifestPath,
        });

        await assert.rejects(
          runVersionedMigrations({
            pool: firstPool,
            serviceName: 'partial-failure-test',
            manifestPath: failureFixture.manifestPath,
            runtimeDbUser: 'cotsel_test_runtime',
          }),
          /missing_function/,
        );
        const residue = await firstPool.query(
          `SELECT
             to_regclass('public.partial_migration_must_rollback') AS relation,
             (SELECT COUNT(*)::integer
              FROM cotsel_schema_migrations
              WHERE service_name = 'partial-failure-test') AS ledger_count`,
        );
        assert.equal(residue.rows[0].relation, null);
        assert.equal(residue.rows[0].ledger_count, 0);
      } finally {
        await runtimePool.end();
        await firstPool.end();
        await secondPool.end();
        fs.rmSync(concurrentFixture.directory, { recursive: true, force: true });
        fs.rmSync(failureFixture.directory, { recursive: true, force: true });
        fs.rmSync(baselineFixture.directory, { recursive: true, force: true });
      }
    });
  },
);

test(
  'baseline adoption preserves an equivalent populated schema and rejects drift first',
  { timeout: 120000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const pool = await createAdminPool(port);
      await pool.query(`CREATE ROLE cotsel_adoption_runtime NOLOGIN`);
      const baselineSql =
        'CREATE TABLE adoption_proof (id BIGINT PRIMARY KEY, value TEXT NOT NULL);';
      const laterVersion = '202608310002';
      const laterSql = "ALTER TABLE adoption_proof ADD COLUMN note TEXT DEFAULT 'preserved-note';";
      const expectedFingerprint = await fingerprintAfterSql(pool, baselineSql);
      const expectedPrefixFingerprint = await fingerprintAfterSql(
        pool,
        `${baselineSql} ${laterSql}`,
      );
      const fixture = createMigrationFixture(
        baselineSql,
        '202608310001',
        expectedFingerprint,
        true,
        true,
      );
      const manifest = JSON.parse(fs.readFileSync(fixture.manifestPath, 'utf8'));
      fs.writeFileSync(path.join(fixture.directory, `${laterVersion}.sql`), laterSql);
      manifest.migrations.push({
        version: laterVersion,
        name: 'add_adoption_note',
        file: `${laterVersion}.sql`,
        sha256: sha256(laterSql),
        schema_sha256: expectedPrefixFingerprint,
      });
      fs.writeFileSync(fixture.manifestPath, JSON.stringify(manifest));

      try {
        await pool.query(baselineSql);
        await pool.query(laterSql);
        await pool.query(`INSERT INTO adoption_proof (id, value) VALUES (1, 'preserved')`);
        const relationBefore = await pool.query(
          `SELECT 'public.adoption_proof'::regclass::oid AS oid`,
        );
        await pool.query('CREATE TABLE unexpected_drift (id BIGINT PRIMARY KEY)');

        await assert.rejects(
          runVersionedMigrations({
            pool,
            serviceName: 'adoption-test',
            manifestPath: fixture.manifestPath,
            runtimeDbUser: 'cotsel_adoption_runtime',
          }),
          /does not match the adoption fingerprint/,
        );
        const rejectedLedger = await pool.query(
          `SELECT to_regclass('public.cotsel_schema_migrations') AS ledger`,
        );
        assert.equal(rejectedLedger.rows[0].ledger, null);

        await pool.query('DROP TABLE unexpected_drift');
        const result = await runVersionedMigrations({
          pool,
          serviceName: 'adoption-test',
          manifestPath: fixture.manifestPath,
          runtimeDbUser: 'cotsel_adoption_runtime',
        });
        assert.equal(result.applied[0].applicationMode, 'adopted');

        const proof = await pool.query(`
          SELECT
            'public.adoption_proof'::regclass::oid AS oid,
            (SELECT value FROM adoption_proof WHERE id = 1) AS value,
            migration.application_mode,
            trim(migration.schema_checksum) AS schema_checksum
          FROM cotsel_schema_migrations migration
          WHERE migration.service_name = 'adoption-test'
          ORDER BY migration.version
        `);
        assert.equal(proof.rows.length, 2);
        assert.equal(proof.rows[0].oid, relationBefore.rows[0].oid);
        assert.equal(proof.rows[0].value, 'preserved');
        assert.ok(proof.rows.every((row) => row.application_mode === 'adopted'));
        assert.deepEqual(
          proof.rows.map((row) => row.schema_checksum),
          [expectedFingerprint, expectedPrefixFingerprint],
        );
      } finally {
        await pool.end();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
      }
    });
  },
);

test(
  'a blocked or interrupted expansion preserves legacy rows and retries exactly once',
  { timeout: 120000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const pool = await createAdminPool(port);
      const runtime = new Pool({
        host: '127.0.0.1',
        port,
        database: 'postgres',
        user: 'legacy_runtime',
        password: 'fixture',
      });
      let fixture;
      try {
        await pool.query(`
          CREATE ROLE legacy_runtime LOGIN PASSWORD 'fixture';
          CREATE TABLE amounts(id integer PRIMARY KEY, amount bigint NOT NULL);
          INSERT INTO amounts SELECT id, 9007199254740992::bigint + id FROM generate_series(1, 100000) id;
          GRANT SELECT, INSERT ON amounts TO legacy_runtime;
        `);
        const legacyRead = async () =>
          (await runtime.query('SELECT count(*) AS rows, sum(amount) AS total FROM amounts'))
            .rows[0];
        const original = await legacyRead();
        const sql = `
          ALTER TABLE amounts ADD COLUMN checked_amount bigint;
          CREATE FUNCTION mirror_legacy_amount() RETURNS trigger LANGUAGE plpgsql AS $fixture$
          BEGIN NEW.checked_amount := NEW.amount; RETURN NEW; END; $fixture$;
          CREATE TRIGGER legacy_amount BEFORE INSERT OR UPDATE OF amount ON amounts
            FOR EACH ROW EXECUTE FUNCTION mirror_legacy_amount();
          UPDATE amounts SET checked_amount = amount;
        `;
        fixture = createMigrationFixture(sql, '202612260001', await fingerprintAfterSql(pool, sql));
        const options = {
          pool,
          serviceName: 'expansion',
          manifestPath: fixture.manifestPath,
          runtimeDbUser: 'legacy_runtime',
          lockTimeoutMs: 250,
        };
        const blocker = await pool.connect();
        try {
          await blocker.query('BEGIN');
          await blocker.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('cotsel:expansion:schema-migrations', 0))",
          );
          await assert.rejects(runVersionedMigrations(options), { code: '55P03' });
        } finally {
          await blocker.query('ROLLBACK');
          blocker.release();
        }
        assert.deepEqual(await legacyRead(), original);
        const reader = await runtime.connect();
        try {
          await reader.query('BEGIN');
          await reader.query('SELECT amount FROM amounts WHERE id=1');
          await assert.rejects(runVersionedMigrations(options), { code: '55P03' });
        } finally {
          await reader.query('ROLLBACK');
          reader.release();
        }
        await assert.rejects(pool.query('SELECT checked_amount FROM amounts'), { code: '42703' });
        await pool.query(`
          CREATE FUNCTION interrupt_backfill() RETURNS trigger LANGUAGE plpgsql AS $fixture$
          BEGIN RAISE EXCEPTION 'fixture interrupted backfill'; END; $fixture$;
          CREATE TRIGGER interrupt AFTER UPDATE ON amounts
            FOR EACH STATEMENT EXECUTE FUNCTION interrupt_backfill();
        `);
        await assert.rejects(runVersionedMigrations(options), /fixture interrupted backfill/);
        await assert.rejects(pool.query('SELECT checked_amount FROM amounts'), { code: '42703' });
        assert.deepEqual(await legacyRead(), original);
        await pool.query('DROP TRIGGER interrupt ON amounts; DROP FUNCTION interrupt_backfill()');
        assert.equal((await runVersionedMigrations(options)).applied.length, 1);
        assert.equal((await runVersionedMigrations(options)).applied.length, 0);
        assert.deepEqual(await legacyRead(), original);
        const mismatch = await pool.query(
          'SELECT count(*) FROM amounts WHERE checked_amount IS DISTINCT FROM amount',
        );
        assert.equal(mismatch.rows[0].count, '0');
        await runtime.query('INSERT INTO amounts (id, amount) VALUES (100001, 1)');
        assert.equal(
          (await runtime.query('SELECT checked_amount FROM amounts WHERE id=100001')).rows[0]
            .checked_amount,
          '1',
        );
        assert.deepEqual(await legacyRead(), {
          rows: '100001',
          total: String(BigInt(original.total) + 1n),
        });
        await assert.rejects(runtime.query('ALTER TABLE amounts DROP COLUMN amount'), {
          code: '42501',
        });
        await assertMigrationHistory(options);
      } finally {
        await runtime.end();
        await pool.end();
        if (fixture) fs.rmSync(fixture.directory, { recursive: true, force: true });
      }
    });
  },
);
