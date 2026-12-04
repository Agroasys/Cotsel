import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import postgresSupport from '../../shared-db/postgres-test-support.js';

const { withPostgresContainer, createAdminPool, dockerAvailable } = postgresSupport;
const sql = readFileSync(
  new URL('../../postgres/init/20-relayer-database.sql', import.meta.url),
  'utf8',
);
const environment = {
  PGUSER: 'postgres',
  PGPASSWORD: 'postgres',
  PGDATABASE: 'postgres',
  RELAYER_DB_RUNTIME_USER: 'cotsel_relayer_app',
  RELAYER_DB_RUNTIME_PASSWORD: 'fixture-runtime',
  RELAYER_DB_MIGRATION_USER: 'cotsel_relayer_migrator',
  RELAYER_DB_MIGRATION_PASSWORD: 'fixture-migrator',
};
function bootstrap(containerName) {
  return spawnSync(
    'docker',
    [
      'exec',
      '-i',
      ...Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      containerName,
      'psql',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { input: sql, encoding: 'utf8' },
  );
}

test(
  'local signer bootstrap is repeatable and refuses privileged reused identities',
  { timeout: 60000, skip: !dockerAvailable },
  async () => {
    await withPostgresContainer(async ({ containerName, port }) => {
      const admin = await createAdminPool(port);
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = bootstrap(containerName);
          assert.equal(result.status, 0, result.stderr);
        }
        assert.equal(
          (
            await admin.query(
              "SELECT has_database_privilege('cotsel_relayer_app', 'cotsel_relayer', 'CREATE') AS allowed",
            )
          ).rows[0].allowed,
          false,
        );
        await admin.query('ALTER ROLE cotsel_relayer_app SUPERUSER');
        assert.notEqual(bootstrap(containerName).status, 0);
        await admin.query('ALTER ROLE cotsel_relayer_app NOSUPERUSER');
        await admin.query('CREATE ROLE privilege_group NOLOGIN');
        await admin.query('GRANT privilege_group TO cotsel_relayer_app');
        assert.notEqual(bootstrap(containerName).status, 0);
      } finally {
        await admin.end();
      }
    });
  },
);
