import assert from 'node:assert/strict';
import test from 'node:test';
import { contractInterface, encodedLog, processBatch, require } from './batchFixture.mjs';

const { createEmptyOverviewCounters } = require('../lib/overviewAggregate');

const batch = (name, save = async () => {}) => ({
  blocks: [
    { header: { height: 4242, hash: '0xblock', timestamp: 1000 }, logs: [encodedLog(name)] },
  ],
  store: {
    find: async () => [],
    insert: async () => {},
    get: async (model) =>
      model.name === 'OverviewSnapshot' ? createEmptyOverviewCounters() : undefined,
    upsert: save,
  },
  log: { info() {}, error() {} },
});

test('every contract event has a projection handler', async () => {
  const unhandled = [];
  for (const { name } of contractInterface.fragments.filter(({ type }) => type === 'event')) {
    await processBatch(batch(name), {
      quarantine: {
        recordPoisonLog: async ({ reason }) => reason === 'UNKNOWN_EVENT' && unhandled.push(name),
      },
      alerts: { poisonLogDetected: async () => {} },
      logger: { error() {} },
    }).catch(() => undefined);
  }
  assert.deepEqual(unhandled, []);
});

test('an unpause binding keeps its proposal and incident references', async () => {
  const saved = [];
  await processBatch(
    batch('UnpauseProposalBound', async (rows) => void saved.push(...[rows].flat())),
  );
  const event = saved.find(({ eventName }) => eventName === 'UnpauseProposalBound');
  assert.equal(event.proposalId, '1');
  assert.equal(event.incidentRef, '0x' + 'ab'.repeat(32));
});
