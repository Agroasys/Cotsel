import assert from 'node:assert/strict';
import test from 'node:test';
import { contractInterface, encodedLog, processBatch, require } from './batchFixture.mjs';

const { createEmptyOverviewCounters } = require('../lib/overviewAggregate');
const { TradeStatus } = require('../lib/model');

async function project(name) {
  const saved = [];
  const identities = [];
  const log = encodedLog(name);
  const ctx = {
    blocks: [{ header: { height: 4242, hash: '0xblock', timestamp: 1000 }, logs: [log] }],
    store: {
      find: async () => [],
      insert: async (rows) => identities.push(...rows),
      get: async (model, id) => {
        if (model.name === 'OverviewSnapshot')
          return { ...createEmptyOverviewCounters(), totalTrades: 1, lockedTrades: 1 };
        if (model.name === 'Trade' && name === 'TradeLocked') return undefined;
        return new model({ id, tradeId: '1', status: TradeStatus.LOCKED, approvals: 0 });
      },
      upsert: async (rows) => saved.push(...[rows].flat()),
    },
    log: { info() {}, error() {} },
  };
  await processBatch(ctx, {
    quarantine: { recordPoisonLog: async () => {} },
    alerts: { poisonLogDetected: async () => {} },
    logger: { error() {} },
  });
  const id = log.getTransaction().hash + '-' + log.logIndex;
  const event = saved.find((row) => row.id === id);
  assert.ok(event, name);
  return { event, identities };
}

test('every contract event produces a projection row', async () => {
  for (const { name } of contractInterface.fragments.filter(({ type }) => type === 'event')) {
    await project(name);
  }
});

test('an unpause binding keeps its proposal and incident references', async () => {
  const { event } = await project('UnpauseProposalBound');
  assert.equal(event.proposalId, '1');
  assert.equal(event.incidentRef, '0x' + 'ab'.repeat(32));
});

test('a treasury sweep records the event at its receipt coordinates', async () => {
  const { event } = await project('TreasurySweepExecuted');
  assert.equal(event.eventName, 'TreasurySweepExecuted');
  assert.equal(event.txHash, '0x' + 'cd'.repeat(32));
  assert.equal(event.logIndex, 2);
  assert.equal(event.transactionIndex, 1);
  assert.equal(event.blockNumber, 4242);
});

test('a treasury sweep also records a replay identity', async () => {
  const { event, identities } = await project('TreasurySweepExecuted');
  assert.deepEqual(
    identities.map((row) => row.id),
    [event.id],
  );
  assert.match(identities[0].digest, /^[0-9a-f]{64}$/);
});
