import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Pool, type PoolConfig } from 'pg';

import { runVersionedMigrations } from '../../../shared-db/migrate';
export const manifestPath = path.resolve(__dirname, '../../src/database/migrations.json');
const image =
  'postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685';
const docker = (args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export interface SigningLedgerDatabase {
  admin: Pool;
  migration: Pool;
  runtime: Pool;
  connectRuntime(service?: string): Pool;
}

export async function withSigningLedgerPostgres(
  action: (database: SigningLedgerDatabase) => Promise<void>,
  databaseName = 'cotsel_relayer',
): Promise<void> {
  const name = `cotsel-relayer-ledger-${process.pid}-${Date.now()}`;
  docker([
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '-e',
    'POSTGRES_PASSWORD=fixture-password',
    '-e',
    `POSTGRES_DB=${databaseName}`,
    '-p',
    '127.0.0.1::5432',
    image,
  ]);
  const pools: Pool[] = [];
  try {
    const port = Number(docker(['port', name, '5432/tcp']).split(':').pop());
    if (!Number.isInteger(port) || port === 5432)
      throw new Error('An isolated random port is required');
    const connection: PoolConfig = {
      host: '127.0.0.1',
      port,
      database: databaseName,
      user: 'postgres',
      password: 'fixture-password',
      connectionTimeoutMillis: 1000,
    };
    const admin = new Pool(connection);
    pools.push(admin);
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.query('SELECT 1');
        break;
      } catch (error) {
        if (attempt >= 40) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    await admin.query(`CREATE ROLE relayer_runtime LOGIN PASSWORD 'fixture-runtime' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      CREATE ROLE relayer_migrator LOGIN PASSWORD 'fixture-migrator' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT USAGE,CREATE ON SCHEMA public TO relayer_migrator;
      ALTER DEFAULT PRIVILEGES FOR ROLE relayer_migrator IN SCHEMA public GRANT SELECT ON TABLES TO relayer_runtime;`);
    const migration = new Pool({
      ...connection,
      user: 'relayer_migrator',
      password: 'fixture-migrator',
      options: '-c app.service_name=relayer -c app.runtime_db_user=relayer_runtime',
    });
    pools.push(migration);
    await runVersionedMigrations({
      pool: migration,
      serviceName: 'relayer',
      manifestPath,
      runtimeDbUser: 'relayer_runtime',
    });
    const connectRuntime = (service = 'relayer') => {
      const pool = new Pool({
        ...connection,
        user: 'relayer_runtime',
        password: 'fixture-runtime',
        options: `-c app.service_name=${service}`,
      });
      pools.push(pool);
      return pool;
    };
    await action({ admin, migration, runtime: connectRuntime(), connectRuntime });
  } finally {
    await Promise.all(pools.map((pool) => pool.end()));
    docker(['rm', '-f', '-v', name]);
  }
}
