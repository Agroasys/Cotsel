import assert from 'node:assert/strict';
import test from 'node:test';
import { id } from 'ethers';
import { ADDRESS, PoisonLogHaltError, require } from './batchFixture.mjs';

const { processOrderEscrowV2Batch } = require('../lib/orderEscrowV2Projection');
const { orderEscrowV2Interface } = require('../lib/abi');
const { IndexerEventIdentity, OrderEscrowV2Event, OverviewSnapshot } = require('../lib/model');

const log = (name, args) => ({
  ...orderEscrowV2Interface.encodeEventLog(name, args),
  address: ADDRESS,
  logIndex: 4,
  transactionIndex: 2,
  getTransaction: () => ({ hash: id('tx') }),
});

const funding = (amount) =>
  log('OrderFunded', [id('order'), id('agreement'), id('policy'), amount]);

function harness() {
  const tables = new Map();
  const quarantined = [];
  const upserted = [];
  const table = (model) => tables.get(model) ?? tables.set(model, new Map()).get(model);
  const save = async (rows) => rows.forEach((row) => table(row.constructor).set(row.id, row));
  const store = {
    find: async (model) => [...table(model).values()],
    insert: save,
    upsert: async (saved) => {
      const rows = [saved].flat();
      upserted.push(...rows.filter((row) => !(row instanceof OverviewSnapshot)));
      await save(rows);
    },
  };
  const run = (log, blockHash = id('block')) => runLogs([log], blockHash);
  const runLogs = (logs, blockHash = id('block')) =>
    processOrderEscrowV2Batch(
      {
        store,
        blocks: [{ header: { height: 15, hash: blockHash, timestamp: 1 }, logs }],
        log: { info() {} },
      },
      {
        quarantine: { recordPoisonLog: async (entry) => void quarantined.push(entry) },
        alerts: { poisonLogDetected: async () => {} },
        logger: { error() {} },
      },
      84532,
      ADDRESS,
    );
  return { run, runLogs, table, quarantined, upserted };
}

test('version 2 stores how far it read, also for blocks without an event', async () => {
  const { runLogs, table } = harness();
  await runLogs([]);
  const [snapshot] = table(OverviewSnapshot).values();
  assert.equal(snapshot.lastProcessedBlock, 15n);
  const stopped = harness();
  await stopped.run(funding(5n));
  stopped.table(OverviewSnapshot).clear();
  await assert.rejects(stopped.run(funding(6n)), PoisonLogHaltError);
  assert.equal(stopped.table(OverviewSnapshot).size, 0);
});

test('version 2 replay keeps one event and its identity', async () => {
  const { run, table, quarantined } = harness();
  await run(funding(5n));
  await run(funding(5n));
  assert.equal(table(OrderEscrowV2Event).size, 1);
  assert.equal(table(IndexerEventIdentity).size, 1);
  assert.equal(quarantined.length, 0);
});

test('version 2 replay with different content stops before it changes the stored event', async () => {
  for (const change of [[funding(6n)], [funding(5n), id('another block')]]) {
    const { run, table, quarantined } = harness();
    await run(funding(5n));
    await assert.rejects(run(...change), PoisonLogHaltError);
    const [event] = table(OrderEscrowV2Event).values();
    assert.equal(event.parameters.amount, '5');
    assert.equal(event.blockHash, id('block'));
    assert.equal(quarantined.length, 1);
  }
});

test('a version 2 row without a digest still protects its amount', async () => {
  const { run, table } = harness();
  await run(funding(5n));
  table(IndexerEventIdentity).clear();
  await assert.rejects(run(funding(6n)), PoisonLogHaltError);
  const [event] = table(OrderEscrowV2Event).values();
  assert.equal(event.parameters.amount, '5');
});

test('a version 2 event with its own id parameter still protects its other parameters', async () => {
  const fragment = orderEscrowV2Interface.getEvent('ResolutionApproved');
  const values = (approver) =>
    fragment.inputs.map(({ name, type }) =>
      type === 'address' ? approver : type === 'bytes32' ? id(name) : type === 'bool' ? true : 1n,
    );
  const { run, table } = harness();
  await run(log('ResolutionApproved', values(ADDRESS)));
  table(IndexerEventIdentity).clear();
  const changed = log('ResolutionApproved', values('0x' + '22'.repeat(20)));
  await assert.rejects(run(changed), PoisonLogHaltError);
});

test('one version 2 batch keeps an identical duplicate once and stops on a conflicting one', async () => {
  const same = harness();
  await same.runLogs([funding(5n), funding(5n)]);
  assert.equal(same.upserted.length, 1);
  const conflict = harness();
  await assert.rejects(conflict.runLogs([funding(5n), funding(6n)]), PoisonLogHaltError);
  assert.equal(conflict.upserted.length, 0);
  assert.equal(conflict.quarantined.length, 1);
});
