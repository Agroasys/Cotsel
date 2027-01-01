/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { Pool } from 'pg';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import { createConfiguredDownstreamServiceRegistry } from '../../src/core/configuredServiceRegistry';
import { RicardianClient } from '../../src/core/ricardianClient';
import { ServiceOrchestrator } from '../../src/core/serviceOrchestrator';
import { config } from './gaslessManagedSignerFixtures';
import { testPostgresPort } from './userActionEnginePostgres';

const ROOT = path.resolve(__dirname, '../../../ricardian');
const GATEWAY_KEY = { id: 'cotsel-gateway', secret: 'local-test-only', active: true };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The real Ricardian service in its own process and database. `stop` and `start` are an outage. */
export async function createRicardianService() {
  const name = `ric_${randomUUID().replace(/-/g, '')}`;
  const connection = {
    host: '127.0.0.1',
    port: testPostgresPort(),
    user: 'postgres',
    password: 'postgres',
  };
  const admin = new Pool({ ...connection, database: 'postgres' });
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD 'local-test-only'`);
  await admin.query(`CREATE DATABASE ${name}`);
  const owner = new Pool({
    ...connection,
    database: name,
    options: `-c app.runtime_db_user=${name}`,
  });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;

  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child!.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  };
  const start = async () => {
    child = fork(path.join(ROOT, 'src/server.ts'), [], {
      cwd: ROOT,
      execArgv: ['-r', 'ts-node/register/transpile-only'],
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        PORT: String(port),
        DB_HOST: '127.0.0.1',
        DB_PORT: String(testPostgresPort()),
        DB_NAME: name,
        DB_USER: name,
        DB_PASSWORD: 'local-test-only',
        AUTH_ENABLED: 'true',
        API_KEYS_JSON: JSON.stringify([GATEWAY_KEY]),
        TENANT_DELEGATION_API_KEYS: GATEWAY_KEY.id,
        NONCE_STORE: 'postgres',
        RATE_LIMIT_ENABLED: 'false',
      },
    });
    for (let attempt = 0; attempt < 400; attempt++) {
      if (child.exitCode !== null) throw new Error('Local Ricardian service exited');
      try {
        if ((await fetch(`${baseUrl}/api/ricardian/v1/health`)).status < 500) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Local Ricardian service did not start');
  };
  const close = async () => {
    await stop();
    await owner.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.query(`DROP ROLE ${name}`);
    await admin.end();
  };

  try {
    await runVersionedMigrations({
      pool: owner,
      serviceName: 'ricardian',
      manifestPath: path.join(ROOT, 'src/database/migrations.json'),
      runtimeDbUser: name,
    });
    await start();
  } catch (error) {
    await close();
    throw error;
  }

  const client = new RicardianClient(
    new ServiceOrchestrator(
      createConfiguredDownstreamServiceRegistry({
        ...config,
        ricardianBaseUrl: baseUrl,
        ricardianServiceApiKey: GATEWAY_KEY.id,
        ricardianServiceApiSecret: GATEWAY_KEY.secret,
        downstreamReadTimeoutMs: 1000,
        downstreamReadRetryBudget: 0,
      }),
    ),
  );
  let sequence = 0;
  return {
    client,
    start,
    stop,
    close,
    /** Registers an order's terms and returns the hash as an execution request carries it. */
    async register(orderId: number, tenantId: string, terms: Record<string, unknown> = {}) {
      const { hash } = await client.registerDocument({
        requestId: `registration-${++sequence}`,
        tenantId,
        documentRef: `agroasys-order:${orderId}:terms:1`,
        terms: { price: '10', order_reference: String(orderId), ...terms },
        metadata: {},
      });
      return `0x${hash}`;
    },
    /** Puts a registration back in the shape it had before owners were recorded. */
    async forgetOwner(hash: string) {
      const bare = hash.slice(2);
      const triggers = 'ALTER TABLE ricardian_hashes';
      await owner.query(`${triggers} DISABLE TRIGGER USER`);
      await owner.query('UPDATE ricardian_hashes SET tenant_id=NULL WHERE hash=$1', [bare]);
      await owner.query(`${triggers} ENABLE TRIGGER USER`);
    },
  };
}
