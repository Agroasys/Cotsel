import assert from 'node:assert/strict';
import test from 'node:test';
import { require } from './batchFixture.mjs';
const { checkReplay } = require('../lib/replay');
const { TradeEvent } = require('../lib/model');
const { assertSameTradeLock } = require('../lib/handlerContext');

test('replay rejects changes to either component of the platform fee', () => {
  const lock = {
    createdAt: new Date(0),
    platformFeesAmount: 5_000_000n,
    platformFeeNetAmount: 1_000_000n,
    settlementSupportFeeAmount: 4_000_000n,
  };
  for (const key of ['platformFeeNetAmount', 'settlementSupportFeeAmount']) {
    assert.throws(() => assertSameTradeLock({ ...lock, [key]: 0n }, lock), /conflicts/);
  }
});
test('legacy rows without digests still protect amounts and relation identities', async () => {
  const identity = '0xabc-1';
  const logs = new Map([
    [
      identity,
      {
        blockNumber: 1,
        blockHash: '0x123',
        txHash: '0xabc',
        log: { logIndex: 1, transactionIndex: 0, address: '0xabc', topics: ['0x123'], data: '0x' },
      },
    ],
  ]);
  const prior = new TradeEvent({ id: identity, trade: { id: '1', paused: true }, claimAmount: 1n });
  const store = { find: async (model) => (model === TradeEvent ? [prior] : []) };
  const next = new TradeEvent({ ...prior, trade: { id: '1', paused: false } });
  assert.equal((await checkReplay(store, [next], logs)).additions.length, 1);
  for (const change of [{ claimAmount: 77n }, { trade: { id: '2' } }]) {
    const result = await checkReplay(store, [new TradeEvent({ ...next, ...change })], logs);
    assert.equal(result.conflict, identity);
    assert.deepEqual(result.additions, []);
  }
});
