import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import pg from 'pg';
import { ADDRESS, dockerAvailable, encodedLog, require } from './batchFixture.mjs';

const { withPostgresContainer } = require('../../shared-db/postgres-test-support');
const { loadIndexerMigrationManifest, runLockedIndexerMigration } = require('../migrate');
const START_BLOCK = 5;
const database = 'cotsel_indexer';
const runtime = 'cotsel_indexer_app';
const migrator = 'cotsel_indexer_migrator';
const quantity = (value) => '0x' + value.toString(16);
const hash = (value) => '0x' + createHash('sha256').update(value).digest('hex');

/** A JSON-RPC chain with a movable head. Each block can move to another fork. */
async function startChain() {
  const forks = new Map();
  const events = new Map();
  const chain = { head: 0, forks, events };
  const blockHash = (height) => hash(`${height}:${forks.get(height) ?? 'a'}`);
  const logsAt = (height) =>
    (events.get(height) ?? []).map((txHash, logIndex) => {
      const { topics, data } = encodedLog('ClaimsPaused');
      return {
        address: ADDRESS,
        topics,
        data,
        blockNumber: quantity(height),
        blockHash: blockHash(height),
        transactionHash: txHash,
        transactionIndex: '0x0',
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
          transactions: (events.get(height) ?? []).map((txHash) => ({
            blockNumber: quantity(height),
            blockHash: blockHash(height),
            transactionIndex: '0x0',
            hash: txHash,
            from: ADDRESS,
            to: ADDRESS,
            input: '0x',
          })),
        };
  const height = (tag) =>
    tag === 'finalized' ? Math.max(0, chain.head - 1) : tag === 'latest' ? chain.head : Number(tag);
  const answer = ({ method, params }) => {
    if (method === 'eth_chainId') return quantity(84532);
    if (method === 'eth_blockNumber') return quantity(chain.head);
    if (method === 'eth_getCode') return height(params[1]) < START_BLOCK ? '0x' : '0x6001';
    if (method === 'eth_getBlockByNumber') return block(height(params[0]));
    if (method === 'eth_getBlockByHash')
      return (
        Array.from({ length: chain.head + 1 }, (_, n) => block(n)).find(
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
  for (const role of [runtime, migrator, 'cotsel_indexer_reader'])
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
async function rewind(databasePort, block) {
  await promisify(execFile)(process.execPath, ['quarantine.js', 'rewind', '--block', `${block}`], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      DB_PORT: String(databasePort),
      DB_NAME: database,
      DB_USER: migrator,
      DB_PASSWORD: 'fixture',
      DB_SSL_MODE: 'disable',
    },
  });
}

/** Runs the compiled production entry point with the restricted runtime identity. */
async function startIndexer(databasePort, rpcUrl) {
  const readinessPort = await freePort();
  const child = spawn(process.execPath, ['lib/main.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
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
  return {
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
    ready: async () =>
      (await fetch(`http://127.0.0.1:${readinessPort}/ready`).catch(() => null))?.status === 200,
    async stop() {
      if (!running()) return;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    },
  };
}

test(
  'the indexer keeps only confirmed blocks across a restart and a tip reorganization',
  { skip: !dockerAvailable, timeout: 120_000 },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const owner = await provision(port);
      const chain = await startChain();
      let indexer;
      const count = async (table) =>
        (await owner.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
      const checkpoint = async () =>
        (await owner.query('SELECT height, hash FROM squid_processor.status')).rows[0];
      const reached = (height) => async () => (await checkpoint())?.height === height;
      try {
        // An earlier release left an unconfirmed block with a projection row.
        await owner.query(`INSERT INTO squid_processor.status(id, height, hash, nonce)
          VALUES (0, 6, '${chain.blockHash(6)}', 0)
          ON CONFLICT (id) DO UPDATE SET height = excluded.height, hash = excluded.hash`);
        await owner.query(`INSERT INTO squid_processor.hot_block VALUES (7, '${hash('stale')}')`);
        await owner.query(`INSERT INTO squid_processor.hot_change_log VALUES
          (7, 0, '{"kind":"sentinel"}'),
          (7, 1, '{"kind":"insert","table":"overview_snapshot","id":"stale"}')`);
        await owner.query(`INSERT INTO overview_snapshot (id, total_trades, locked_trades,
          stage1_trades, stage2_trades, completed_trades, disputed_trades, cancelled_trades,
          last_processed_block, last_indexed_at) VALUES ('stale', 9, 9, 0, 0, 0, 0, 0, 7, now())`);

        const event = hash('escrow event');
        await assert.rejects(rewind(port, 6), /unconfirmed block/);
        assert.equal(await count('squid_processor.hot_block'), 1);
        chain.head = 10;
        chain.events.set(10, [event]);
        indexer = await startIndexer(port, chain.url);
        await indexer.until(reached(9), 'the confirmed checkpoint');
        await indexer.until(indexer.ready, 'readiness');
        await delay(500);
        assert.equal(await count('squid_processor.hot_block'), 0);
        assert.equal(await count('indexer_event_identity'), 0, 'the tip is not confirmed');
        assert.equal(await count("overview_snapshot WHERE id = 'stale'"), 0);

        // The confirmed height equals the checkpoint, so there is nothing to process yet.
        await indexer.stop();
        indexer = await startIndexer(port, chain.url);
        await indexer.until(indexer.ready, 'readiness after a caught-up restart');
        await delay(1000);
        await indexer.until(indexer.ready, 'a running caught-up indexer');

        // The tip moves to another fork and the event lands one block later.
        chain.forks.set(10, 'b');
        chain.events.delete(10);
        chain.events.set(11, [event]);
        chain.head = 12;
        await indexer.until(reached(11), 'the checkpoint after the reorganization');
        assert.equal((await checkpoint()).hash, chain.blockHash(11));
        const { rows } = await owner.query('SELECT id FROM indexer_event_identity');
        assert.deepEqual(rows, [{ id: `${event}-0` }]);
        assert.equal(await count('system_event WHERE block_number = 11'), 1);
        assert.equal(await count('indexer_quarantined_log'), 0);

        await indexer.stop();
        await rewind(port, 10);
        assert.deepEqual(await checkpoint(), { height: 9, hash: '0x' });
        chain.head = 13;
        indexer = await startIndexer(port, chain.url);
        await indexer.until(reached(12), 'the replay after a rewind');
        assert.equal(await count('system_event WHERE block_number = 11'), 1);
      } finally {
        await indexer?.stop();
        await chain.close();
        await owner.end();
      }
    });
  },
);

test(
  'a reorganization deeper than the confirmation depth stops a running indexer before it writes',
  { skip: !dockerAvailable, timeout: 120_000 },
  async () => {
    await withPostgresContainer(async ({ port }) => {
      const owner = await provision(port);
      const chain = await startChain();
      let indexer;
      const stored = async () => ({
        checkpoint: (await owner.query('SELECT height, hash FROM squid_processor.status')).rows[0],
        events: (await owner.query('SELECT id FROM system_event ORDER BY id')).rows,
      });
      try {
        chain.head = 10;
        chain.events.set(9, [hash('orphan')]);
        indexer = await startIndexer(port, chain.url);
        await indexer.until(async () => (await stored()).checkpoint?.height === 9, 'block 9');
        const before = await stored();
        assert.deepEqual(before.events, [{ id: `${hash('orphan')}-0` }]);

        // Two blocks are replaced while the process runs, then the chain moves on.
        for (const height of [9, 10]) chain.forks.set(height, 'b');
        chain.events.set(9, [hash('replacement')]);
        chain.head = 13;
        const live = await indexer.exited();
        assert.notEqual(live.code, 0);
        assert.match(live.output, /left the chain|hash does not match the chain/);
        assert.deepEqual(await stored(), before);
        const alerts = await owner.query('SELECT dedup_key, severity FROM notification_outbox');
        assert.deepEqual(alerts.rows, [
          { dedup_key: 'indexer:poison:chain-diverged', severity: 'critical' },
        ]);

        indexer = await startIndexer(port, chain.url);
        const restarted = await indexer.exited();
        assert.notEqual(restarted.code, 0);
        assert.match(restarted.output, /hash does not match the chain/);
        assert.deepEqual(await stored(), before);
      } finally {
        await indexer?.stop();
        await chain.close();
        await owner.end();
      }
    });
  },
);
