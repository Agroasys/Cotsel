const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const workspace = path.resolve(__dirname, '..');
const { dockerAvailable, withPostgresContainer, createAdminPool } = require(
  path.join(workspace, 'shared-db/postgres-test-support'),
);
const { runVersionedMigrations, assertMigrationHistory } = require(
  path.join(workspace, 'shared-db/migrate'),
);
const { Pool } = require('pg');
const services = [
  'auth',
  'gateway',
  'oracle',
  'reconciliation',
  'relayer',
  'ricardian',
  'treasury',
];
const docker = (container, args, input) =>
  execFileSync('docker', ['exec', '-i', container, ...args], {
    input,
    maxBuffer: 20 * 1024 * 1024,
  });
async function rehearse(src, dst) {
  const admins = [await createAdminPool(src.port), await createAdminPool(dst.port)];
  try {
    for (const service of services) {
      for (const admin of admins)
        await admin.query(
          `CREATE ROLE ${service}_reader_test LOGIN NOINHERIT PASSWORD 'localfixture'`,
        );
    }
    for (const serviceName of services) {
      const database = 'cotsel_' + serviceName;
      const runtimeDbUser = serviceName + '_reader_test';
      const manifestPath = path.join(workspace, serviceName, 'src/database/migrations.json');
      const poolFor = (port, isAdmin = false, scope = serviceName) =>
        new Pool({
          port,
          host: '127.0.0.1',
          database,
          user: isAdmin ? 'postgres' : runtimeDbUser,
          password: isAdmin ? 'postgres' : 'localfixture',
          options: '-c app.service_name=' + scope + ' -c app.runtime_db_user=' + runtimeDbUser,
        });
      await admins[0].query('CREATE DATABASE ' + database);
      await admins[0].query('REVOKE ALL ON DATABASE ' + database + ' FROM PUBLIC');
      await admins[0].query('GRANT CONNECT ON DATABASE ' + database + ' TO ' + runtimeDbUser);
      const pool = poolFor(src.port, true);
      try {
        const migration = await runVersionedMigrations({
          pool,
          serviceName,
          manifestPath,
          runtimeDbUser,
        });
        assert.equal(migration.applied.length, migration.declared);
        if (serviceName === 'relayer')
          await pool.query(`
          INSERT INTO relayer_signing_requests VALUES ('test-claim','0x'||repeat('a',64),repeat('b',64),'test','create_trade',84532,'0x'||repeat('c',40),42,2,repeat('d',64),now(),now());
          INSERT INTO relayer_signing_request_events(request_id,outcome) VALUES ('test-claim','unknown');
        `);
      } finally {
        await pool.end();
      }
      const dump = docker(src.containerName, ['pg_dump', '-U', 'postgres', '-Fc', database]);
      // PG16 reparses a text[] cast on a varchar literal array as one cast
      // per element. Bind the original array type before that outer cast.
      // Only schema sections from these disposable fixtures pass through here.
      const expectedCasts = { gateway: 10, oracle: 6, reconciliation: 1, treasury: 14 };
      let casts = 0;
      const schemaSection = (section, db) => {
        const sql = docker(
          src.containerName,
          [
            'pg_restore',
            '--section=' + section,
            ...(section === 'pre-data' ? ['--create'] : []),
            '-f',
            '-',
          ],
          dump,
        ).toString('utf8');
        const normalized = sql
          .split('\n')
          .map((line) => {
            if (!/^\s*(?:CONSTRAINT \S+ CHECK |CREATE (?:UNIQUE )?INDEX )/.test(line)) return line;
            return line.replace(
              /\(ARRAY\[(?:'[a-zA-Z0-9_.-]+'::character varying(?:, )?)+\]\)::text\[\]/g,
              (part) => {
                casts++;
                return part.replace(')::text[]', ')::character varying[]::text[]');
              },
            );
          })
          .join('\n');
        docker(
          dst.containerName,
          ['psql', '-X', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-d', db],
          normalized,
        );
      };
      schemaSection('pre-data', 'postgres');
      docker(
        dst.containerName,
        ['pg_restore', '-U', 'postgres', '--data-only', '--exit-on-error', '-d', database],
        dump,
      );
      schemaSection('post-data', database);
      assert.equal(casts, expectedCasts[serviceName] ?? 0, serviceName);
      let state;
      let baseline;
      for (const target of [src, dst]) {
        const admin = poolFor(target.port, true),
          runtime = poolFor(target.port);
        try {
          const names = (
            await admin.query(
              "SELECT format('public.%I',tablename) AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
            )
          ).rows;
          const all = [];
          for (const { name } of names)
            all.push([
              name,
              (await admin.query('SELECT to_jsonb(t)::text AS row FROM ' + name + ' t ORDER BY 1'))
                .rows,
            ]);
          const sequences = (
            await admin.query(
              "SELECT format('public.%I',sequencename) AS name FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename",
            )
          ).rows;
          for (const { name } of sequences)
            all.push([name, (await admin.query('SELECT last_value,is_called FROM ' + name)).rows]);
          if (state) assert.deepEqual(all, state);
          state = all;
          await assertMigrationHistory({ pool: runtime, serviceName, manifestPath });
          const result = await admin.query(`
            SELECT relname,relrowsecurity,relforcerowsecurity,relacl::text
            FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'
            ORDER BY relname`);
          if (baseline) assert.deepEqual(result.rows, baseline);
          baseline = result.rows;
          await assert.rejects(runtime.query('CREATE TABLE public.ddl_probe (id int)'), {
            code: '42501',
          });
          const other = await admin.query(
            "SELECT bool_or(has_database_privilege(role_name,current_database(),'CONNECT')) AS allowed FROM unnest($1::text[]) AS role_name",
            [services.filter((name) => name !== serviceName).map((n) => n + '_reader_test')],
          );
          assert.equal(other.rows[0].allowed, false);
          const ledger = await runtime.query('SELECT count(*) FROM cotsel_schema_migrations');
          assert.equal(Number(ledger.rows[0].count), require(manifestPath).migrations.length);
          if (serviceName === 'relayer') {
            assert.equal(
              (
                await runtime.query(
                  "SELECT outcome FROM relayer_signing_request_events WHERE request_id='test-claim'",
                )
              ).rows[0].outcome,
              'unknown',
            );
            await assert.rejects(runtime.query('DELETE FROM relayer_signing_requests'), {
              code: '42501',
            });
            const wrong = poolFor(target.port, false, 'gateway');
            try {
              assert.equal(
                (await wrong.query('SELECT * FROM relayer_signing_requests')).rowCount,
                0,
              );
            } finally {
              await wrong.end();
            }
          }
        } finally {
          await admin.end();
          await runtime.end();
        }
      }
      assert.deepEqual(
        baseline.filter((r) => !r.relrowsecurity || !r.relforcerowsecurity).map((r) => r.relname),
        ['cotsel_schema_migrations'],
      );
    }
  } finally {
    for (const admin of admins) await admin.end();
  }
}
test(
  'PostgreSQL 16 logical restore reproduces every service manifest, grant, row and sequence',
  { skip: !dockerAvailable, timeout: 180000 },
  async () => {
    await withPostgresContainer((src) => withPostgresContainer((dst) => rehearse(src, dst)));
  },
);
