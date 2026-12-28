import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { ADDRESS, encodedLog, localPostgres, require } from './batchFixture.mjs';

const { createAdminPool, withPostgresContainer } = require('../../shared-db/postgres-test-support');
const { loadIndexerMigrationManifest, runLockedIndexerMigration } = require('../migrate');
const START_BLOCK = 5;
const database = 'cotsel_indexer';
const runtime = 'cotsel_indexer_app';
const migrator = 'cotsel_indexer_migrator';
const roles = [runtime, migrator, 'cotsel_indexer_reader'];
const quantity = (value) => '0x' + value.toString(16);
const hash = (value) => '0x' + createHash('sha256').update(value).digest('hex');

/** A JSON-RPC chain with a movable head. Each block can move to another fork. */
async function startChain() {
  const forks = new Map();
  const events = new Map();
  const chain = { head: 0, forks, events, unknown: new Set() };
  const blockHash = (height) => hash(`${height}:${forks.get(height) ?? 'a'}`);
  const logsAt = (height) =>
    (events.get(height) ?? []).map((txHash, logIndex) => {
      const { topics, data } = encodedLog('ClaimsPaused');
      if (chain.unknown.has(height)) topics[0] = hash('unknown');
      return {
        address: ADDRESS,
        topics,
        data,
        blockNumber: quantity(height),
        blockHash: blockHash(height),
        transactionHash: txHash,
        transactionIndex: quantity(logIndex),
        logIndex: quantity(logIndex),
      };
    });
  const block = (height) =>
    height > chain.head
      ? null
      : {
          number: quantity(height),
          hash: blockHash(height),
          parentHash: height ? blockHash(height - 1) : '0x' + '00'.repeat(32),
          timestamp: quantity(1_800_000_000 + height),
          logsBloom: '0x' + (events.has(height) ? '01' : '00').repeat(256),
          transactions: (events.get(height) ?? []).map((txHash, index) => ({
            blockNumber: quantity(height),
            blockHash: blockHash(height),
            transactionIndex: quantity(index),
            hash: txHash,
            from: ADDRESS,
            to: ADDRESS,
            input: '0x',
          })),
        };
  const height = (tag) =>
    tag === 'finalized' ? Math.max(0, chain.head - 1) : tag === 'latest' ? chain.head : Number(tag);
  const getBlock = (number, full) => {
    const value = block(number);
    if (value && !full) value.transactions = value.transactions.map((tx) => tx.hash);
    return value;
  };
  const answer = ({ method, params }) => {
    if (method === 'eth_chainId') return quantity(84532);
    if (method === 'eth_blockNumber') return quantity(chain.head);
    if (method === 'eth_getCode') return height(params[1]) < START_BLOCK ? '0x' : '0x6001';
    if (method === 'eth_getBlockByNumber') return getBlock(height(params[0]), params[1]);
    if (method === 'eth_getBlockByHash')
      return (
        Array.from({ length: chain.head + 1 }, (_, n) => getBlock(n, params[1])).find(
          (entry) => entry.hash === params[0],
        ) ?? null
      );
    if (method === 'eth_getLogs') {
      const [from, to] = [height(params[0].fromBlock), height(params[0].toBlock)];
      return Array.from({ length: to - from + 1 }, (_, n) => logsAt(from + n)).flat();
    }
    throw new Error(`Unexpected RPC method ${method}`);
  };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    const reply = (entry) => ({ jsonrpc: '2.0', id: entry.id, result: answer(entry) });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(Array.isArray(input) ? input.map(reply) : reply(input)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(chain, {
    blockHash,
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

async function freePort() {
  const socket = createSocket();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function provision(port) {
  const connect = (user, name, password = 'fixture') =>
    new pg.Pool({ host: '127.0.0.1', port, user, database: name, password });
  const admin = connect('postgres', 'postgres', 'postgres');
  for (const role of roles)
    await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD 'fixture'`);
  await admin.query(`CREATE DATABASE ${database} OWNER ${migrator}`);
  await admin.end();
  const owner = connect(migrator, database);
  const migrations = loadIndexerMigrationManifest(
    fileURLToPath(new URL('../db/migrations.json', import.meta.url)),
  );
  await runLockedIndexerMigration({
    pool: owner,
    migrations,
    execute: async () => {
      await owner.query(
        'CREATE TABLE migrations (id serial PRIMARY KEY, timestamp bigint NOT NULL, name text NOT NULL)',
      );
      for (const migration of migrations) {
        await new (require(migration.absolutePath))().up(owner);
        await owner.query('INSERT INTO migrations(timestamp, name) VALUES ($1, $2)', [
          migration.version,
          migration.typeormName,
        ]);
      }
    },
  });
  await owner.query(`GRANT USAGE ON SCHEMA squid_processor TO ${runtime}`);
  await owner.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA squid_processor TO ${runtime}`,
  );
  return owner;
}

/** Runs the operator command with the database owner identity. */
async function rewind(databasePort, block, rpcUrl) {
  await promisify(execFile)(process.execPath, ['quarantine.js', 'rewind', '--block', `${block}`], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      DB_PORT: String(databasePort),
      DB_NAME: database,
      DB_USER: migrator,
      START_BLOCK: String(START_BLOCK),
      RPC_ENDPOINT: rpcUrl,
      DB_PASSWORD: 'fixture',
      DB_SSL_MODE: 'disable',
    },
  });
}

/** Runs the compiled production entry point with the restricted runtime identity. */
async function startIndexer(
  databasePort,
  rpcUrl,
  cwd = fileURLToPath(new URL('..', import.meta.url)),
  retries = 3,
) {
  const readinessPort = await freePort();
  const child = spawn(process.execPath, ['lib/main.js'], {
    cwd,
    env: {
      ...process.env,
      DB_PORT: String(databasePort),
      DB_NAME: database,
      DB_USER: runtime,
      DB_PASS: 'fixture',
      DB_PASSWORD: 'fixture',
      DB_SSL: 'false',
      RPC_ENDPOINT: rpcUrl,
      RPC_HEAD_POLL_INTERVAL_MS: '100',
      START_BLOCK: String(START_BLOCK),
      RATE_LIMIT: '1000',
      READINESS_PORT: String(readinessPort),
      NOTIFICATIONS_ENABLED: 'true',
      NOTIFICATIONS_WEBHOOK_URL: 'http://127.0.0.1:9/alerts',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const running = () => child.exitCode === null && child.signalCode === null;
  // Only accept a probe after this process has bound its port. Retry an ephemeral port collision.
  const deadline = Date.now() + 20000;
  while (running() && !output.includes('rpc.primary_selected') && Date.now() < deadline)
    await delay(25);
  if (!running() && output.includes('EADDRINUSE') && retries > 0)
    return startIndexer(databasePort, rpcUrl, cwd, retries - 1);
  const status = async (path) => (await fetch(`http://127.0.0.1:${readinessPort}/${path}`)).status;
  return {
    status,
    async until(condition, description) {
      for (const end = Date.now() + 20_000; Date.now() < end; await delay(50)) {
        assert.ok(running(), `Indexer exited while waiting for ${description}:\n${output}`);
        if (await condition()) return;
      }
      assert.fail(`Timed out waiting for ${description}:\n${output}`);
    },
    /** Waits until the process stops by itself and returns what it logged. */
    async exited() {
      for (const end = Date.now() + 20_000; Date.now() < end; await delay(50))
        if (!running()) return { code: child.exitCode, output };
      assert.fail(`The indexer did not stop:\n${output}`);
    },
    ready: async () => (await status('ready')) === 200,
    async stop() {
      if (!running()) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    },
  };
}

export { hash };

/** A local server outlives the test. It must not have these names yet, so only this test's own are removed. */
async function withLocalServer(run) {
  const port = Number(process.env.INDEXER_TEST_POSTGRES_PORT || 5432);
  const admin = await createAdminPool(port);
  try {
    const { rowCount } = await admin.query(
      'SELECT FROM pg_roles WHERE rolname = ANY($1) UNION ALL SELECT FROM pg_database WHERE datname = $2',
      [roles, database],
    );
    assert.equal(rowCount, 0, 'Use a PostgreSQL server that holds no indexer');
    try {
      await run({ port });
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      for (const role of roles) await admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
  } finally {
    await admin.end();
  }
}

export async function withIndexerChain(exercise) {
  await (localPostgres ? withLocalServer : withPostgresContainer)(async ({ port }) => {
    const owner = await provision(port);
    const chain = await startChain();
    let service;
    const start = async (cwd) => {
      await service?.stop();
      service = await startIndexer(port, chain.url, cwd);
      return service;
    };
    const count = async (table) =>
      (await owner.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    const checkpoint = async () =>
      (await owner.query('SELECT height, hash FROM squid_processor.status')).rows[0];
    const reached = (height) => async () => (await checkpoint())?.height === height;
    try {
      await exercise({
        owner,
        chain,
        start,
        count,
        checkpoint,
        reached,
        rewind: (block) => rewind(port, block, chain.url),
      });
    } finally {
      await service?.stop();
      await chain.close();
      await owner.end();
    }
  });
}
