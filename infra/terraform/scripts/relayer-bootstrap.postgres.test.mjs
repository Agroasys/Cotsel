import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import postgresSupport from '../../../shared-db/postgres-test-support.js';

const { createAdminPool, dockerAvailable, withPostgresContainer } = postgresSupport;
const source = readFileSync(
  new URL('../staging-platform/database-bootstrap.tf', import.meta.url),
  'utf8',
);
const body = source
  .match(/database_bootstrap_command = <<-COMMAND\n([\s\S]*?)\n {2}COMMAND/)[1]
  .replace(/^ {4}/gm, '')
  .replaceAll('$${', '${');
const createRoles = body.match(
  /SELECT format\('CREATE ROLE %I NOLOGIN[^\n]*, role_name\)[\s\S]*?\\gexec/,
)[0];
const sectionStart = body.lastIndexOf(
  'export PGUSER=',
  body.indexOf('-- Stop before enabling credentials'),
);
const sectionEnd = body.indexOf('unset RELAYER_MIGRATION_PASSWORD', sectionStart);
const bootstrap = body.slice(sectionStart, sectionEnd);
const previousServices = [
  'auth',
  'gateway',
  'indexer',
  'oracle',
  'reconciliation',
  'ricardian',
  'treasury',
];

function shell(command, containerName) {
  const environment = {
    PGHOST: '127.0.0.1',
    PGPORT: '5432',
    PGSSLMODE: 'disable',
    PGUSER: 'cotsel_bootstrap_admin',
    PGPASSWORD: 'fixture-bootstrap',
    MASTER_USERNAME: 'cotsel_bootstrap_admin',
    MASTER_PASSWORD: 'fixture-bootstrap',
    RELAYER_MIGRATION_USERNAME: 'cotsel_relayer_migrator',
    RELAYER_MIGRATION_PASSWORD: 'fixture-migrator',
    RELAYER_RUNTIME_USERNAME: 'cotsel_relayer_runtime',
    RELAYER_RUNTIME_PASSWORD: 'fixture-runtime',
  };
  return spawnSync(
    'docker',
    [
      'exec',
      '-i',
      ...Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      containerName,
      'sh',
      '-ec',
      command,
    ],
    { encoding: 'utf8' },
  );
}

test(
  'restricted PostgreSQL administrator bootstraps isolated relayer roles and refuses privilege drift',
  { timeout: 60000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ port, containerName }) => {
      const admin = await createAdminPool(port);
      try {
        await admin.query(
          "CREATE ROLE cotsel_bootstrap_admin LOGIN NOSUPERUSER CREATEDB CREATEROLE PASSWORD 'fixture-bootstrap'",
        );
        for (const service of previousServices) {
          await admin.query(`CREATE DATABASE cotsel_${service}`);
          await admin.query(`REVOKE ALL ON DATABASE cotsel_${service} FROM PUBLIC`);
        }
        const roles = shell(
          `psql --dbname postgres --set ON_ERROR_STOP=1 <<'SQL'\n${createRoles}\nSQL`,
          containerName,
        );
        assert.equal(roles.status, 0, roles.stderr);
        const result = shell(bootstrap, containerName);
        assert.equal(result.status, 0, result.stderr);
        const owner = await admin.query(
          `SELECT pg_get_userbyid(datdba) AS owner, datallowconn AS enabled,
             pg_has_role('cotsel_bootstrap_admin', 'cotsel_relayer_migrator', 'SET') AS can_assume_migrator
             FROM pg_database WHERE datname = 'cotsel_relayer'`,
        );
        assert.deepEqual(owner.rows, [
          { owner: 'cotsel_bootstrap_admin', enabled: true, can_assume_migrator: false },
        ]);
        const facts = await admin.query(
          `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls FROM pg_roles WHERE rolname LIKE 'cotsel_relayer_%' ORDER BY rolname`,
        );
        assert.equal(facts.rows.length, 2);
        for (const row of facts.rows) {
          assert.equal(row.rolcanlogin, true);
          for (const key of [
            'rolsuper',
            'rolcreatedb',
            'rolcreaterole',
            'rolinherit',
            'rolreplication',
            'rolbypassrls',
          ])
            assert.equal(row[key], false);
        }
        for (const role of ['cotsel_relayer_migrator', 'cotsel_relayer_runtime']) {
          for (const service of previousServices) {
            assert.equal(
              (
                await admin.query('SELECT has_database_privilege($1, $2, $3) AS permitted', [
                  role,
                  `cotsel_${service}`,
                  'CONNECT',
                ])
              ).rows[0].permitted,
              false,
            );
          }
        }
        assert.equal(
          (
            await admin.query(
              `SELECT has_database_privilege('cotsel_relayer_runtime', 'cotsel_relayer', 'CREATE') AS permitted`,
            )
          ).rows[0].permitted,
          false,
        );
        const defaults = shell(
          `export PGUSER=cotsel_relayer_migrator PGPASSWORD=fixture-migrator
psql --dbname cotsel_relayer --set ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE public.cotsel_schema_migrations(id bigint);
SELECT tableowner, has_table_privilege('cotsel_relayer_runtime', 'public.cotsel_schema_migrations', 'SELECT') AS can_read,
       has_table_privilege('cotsel_relayer_runtime', 'public.cotsel_schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS can_mutate
FROM pg_tables WHERE schemaname = 'public' AND tablename = 'cotsel_schema_migrations';
SQL`,
          containerName,
        );
        assert.equal(defaults.status, 0, defaults.stderr);
        assert.match(defaults.stdout, /cotsel_relayer_migrator\s+\|\s+t\s+\|\s+f/);
        await admin.query('CREATE ROLE cotsel_gateway_runtime NOLOGIN');
        await admin.query('GRANT CONNECT ON DATABASE cotsel_relayer TO cotsel_gateway_runtime');
        const foreignRole = shell(bootstrap, containerName);
        assert.notEqual(foreignRole.status, 0);
        assert.match(foreignRole.stdout, /existing service role can connect/);
        await admin.query('REVOKE CONNECT ON DATABASE cotsel_relayer FROM cotsel_gateway_runtime');
        const retry = shell(bootstrap, containerName);
        assert.equal(retry.status, 0, retry.stderr);
        await admin.query('GRANT CONNECT ON DATABASE cotsel_gateway TO PUBLIC');
        const unsafe = shell(bootstrap, containerName);
        assert.notEqual(unsafe.status, 0);
        assert.match(unsafe.stdout, /Relayer isolation failed/);
        assert.doesNotMatch(unsafe.stdout + unsafe.stderr, /fixture-migrator|fixture-runtime/);
        await admin.query('REVOKE CONNECT ON DATABASE cotsel_gateway FROM PUBLIC');
        await admin.query('ALTER ROLE cotsel_relayer_runtime CREATEDB');
        const elevatedRole = shell(bootstrap, containerName);
        assert.notEqual(elevatedRole.status, 0);
        assert.match(elevatedRole.stdout, /roles have unexpected privileges or memberships/);
        await admin.query('ALTER ROLE cotsel_relayer_runtime NOCREATEDB');
        await admin.query('ALTER DATABASE cotsel_relayer OWNER TO postgres');
        const wrongOwner = shell(bootstrap, containerName);
        assert.notEqual(wrongOwner.status, 0);
        assert.match(wrongOwner.stdout, /ownership differs from the bootstrap identity/);
        await admin.query('ALTER DATABASE cotsel_relayer OWNER TO cotsel_bootstrap_admin');
        await admin.query('DROP DATABASE cotsel_auth');
        assert.notEqual(shell(bootstrap, containerName).status, 0);
      } finally {
        await admin.end();
      }
    });
  },
);
