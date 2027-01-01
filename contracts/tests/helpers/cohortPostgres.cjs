/** SPDX-License-Identifier: Apache-2.0 */
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');
const { runVersionedMigrations } = require('../../../shared-db/migrate');
const {
  loadIndexerMigrationManifest,
  recordIndexerChecksums,
} = require('../../../indexer/migrate');

async function createCohortDatabases(label) {
  const url = new URL(process.env.COHORT_TEST_POSTGRES_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('Cohort proof requires local disposable PostgreSQL');
  url.pathname = '/postgres';
  const admin = new Pool({ connectionString: url.toString() });
  const prefix = `cohort_${randomBytes(6).toString('hex')}_${label}`;
  const pools = {};
  const databases = {};
  const roles = [];
  async function close() {
    await Promise.all(Object.values(pools).map((pool) => pool.end()));
    try {
      for (const name of Object.values(databases))
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      for (const role of roles) await admin.query(`DROP ROLE IF EXISTS ${role}`);
    } finally {
      await admin.end();
    }
  }
  try {
    for (const component of [
      'indexer',
      'gateway',
      'oracle',
      'relayer',
      'reconciliation',
      'treasury',
    ]) {
      const database = `${prefix}_${component}`;
      const role = `${database}_app`;
      databases[component] = database;
      await admin.query(`CREATE DATABASE ${database}`);
      await admin.query(
        `CREATE ROLE ${role} LOGIN PASSWORD 'local-fixture' NOSUPERUSER NOBYPASSRLS`,
      );
      roles.push(role);
      await admin.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
      const location = new URL(url);
      location.pathname = `/${database}`;
      const owner = new Pool({
        connectionString: location.toString(),
        max: 1,
        options: `-c app.runtime_db_user=${role}`,
      });
      try {
        if (component === 'indexer') {
          const migrations = loadIndexerMigrationManifest(
            path.resolve(__dirname, '../../../indexer/db/migrations.json'),
          );
          await owner.query('BEGIN');
          for (const migration of migrations) {
            const Migration = require(migration.absolutePath);
            await new Migration().up({
              query: async (sql, args) => (await owner.query(sql, args)).rows,
            });
          }
          await owner.query(
            'CREATE TABLE migrations(id SERIAL PRIMARY KEY,timestamp bigint NOT NULL,name varchar NOT NULL)',
          );
          for (const migration of migrations)
            await owner.query('INSERT INTO migrations(timestamp,name) VALUES($1,$2)', [
              migration.version,
              migration.typeormName,
            ]);
          await owner.query('COMMIT');
          await recordIndexerChecksums(owner, migrations);
          await owner.query(`GRANT USAGE ON SCHEMA public,squid_processor TO ${role}`);
          await owner.query(
            `GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public,squid_processor TO ${role}`,
          );
          await owner.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
        } else {
          await runVersionedMigrations({
            pool: owner,
            serviceName: component,
            runtimeDbUser: role,
            manifestPath: path.resolve(
              __dirname,
              `../../../${component}/src/database/migrations.json`,
            ),
          });
        }
      } finally {
        await owner.end();
      }
      location.username = role;
      location.password = 'local-fixture';
      pools[component] = new Pool({
        connectionString: location.toString(),
        max: 2,
        options: `-c app.service_name=${component}`,
      });
    }
    // Remaining services are isolated by the rendered runtime model; this proof opens only financial observation databases.
    for (const component of ['auth', 'ricardian']) databases[component] = `${prefix}_${component}`;
    return { pools, databases, url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
module.exports = { createCohortDatabases };
