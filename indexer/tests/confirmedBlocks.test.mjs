import assert from 'node:assert/strict';
import test from 'node:test';
import { require } from './batchFixture.mjs';

const { assertBatchExtendsCheckpoint, reportDivergence } = require('../lib/confirmedBlocks');
const { ChainDivergedError, assertCheckpointOnChain } = require('../lib/chainReadiness');
const { RpcUnavailableError } = require('../lib/rpc-preflight');
const hash = (digit) => '0x' + digit.repeat(64);
const block = (height, own, parent) => ({ height, hash: hash(own), parentHash: hash(parent) });

/** Runs the check against a chain that has the given hash at each height. */
async function check(t, { checkpoint, blocks, chain = {} }) {
  const read = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const height = Number(JSON.parse(body).params[0]);
    read.push(height);
    const result = chain[height]
      ? { number: '0x' + height.toString(16), hash: chain[height] }
      : null;
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  await assertBatchExtendsCheckpoint({
    blocks,
    readCheckpoint: async () => checkpoint,
    rpcUrl: 'http://rpc.invalid',
    startBlock: 5,
  });
  return read;
}

test('adjacent blocks are linked by their parent hashes without a chain read', async (t) => {
  const checkpoint = { height: 9, hash: hash('9') };
  const linked = [block(10, 'a', '9'), block(11, 'b', 'a')];
  assert.deepEqual(await check(t, { checkpoint, blocks: linked }), []);
  for (const blocks of [[block(10, 'a', 'f')], [block(10, 'a', '9'), block(11, 'b', 'f')]])
    await assert.rejects(check(t, { checkpoint, blocks }), /left the chain/);
});

test('a gap is checked against the chain, from the checkpoint and inside a batch', async (t) => {
  const checkpoint = { height: 9, hash: hash('9') };
  const blocks = [block(12, 'c', 'b'), block(15, 'f', 'e')];
  const chain = { 9: hash('9'), 12: hash('c') };
  assert.deepEqual(await check(t, { checkpoint, blocks, chain }), [9, 12]);
  for (const height of [9, 12])
    await assert.rejects(
      check(t, { checkpoint, blocks, chain: { ...chain, [height]: hash('0') } }),
      /hash does not match/,
    );
  // A node that lost sight of the block is behind. That is no proof of a reorganization.
  await assert.rejects(check(t, { checkpoint, blocks, chain: {} }), RpcUnavailableError);
});

test('a first start and a rewind marker have no earlier block to compare', async (t) => {
  for (const checkpoint of [null, { height: 9, hash: '0x' }])
    assert.deepEqual(await check(t, { checkpoint, blocks: [block(10, 'a', '9')] }), []);
});

test('a node behind the checkpoint lets startup try the next endpoint', async () => {
  await assert.rejects(
    assertCheckpointOnChain({
      rpcUrl: 'http://rpc.invalid',
      checkpoint: { height: 9, hash: hash('9') },
      startBlock: 5,
      confirmedHeight: 8n,
    }),
    RpcUnavailableError,
  );
});

test('only a proven divergence raises the critical alert, and the cause survives', async () => {
  const raised = [];
  const alerts = { chainDiverged: async (reason) => void raised.push(reason) };
  const diverged = new ChainDivergedError('block 9 left the chain');
  const lagging = new RpcUnavailableError('behind');
  await assert.rejects(reportDivergence(alerts, lagging), lagging);
  assert.deepEqual(raised, []);
  await assert.rejects(reportDivergence(alerts, diverged), diverged);
  assert.deepEqual(raised, ['block 9 left the chain']);
  const broken = { chainDiverged: async () => Promise.reject(new Error('outbox down')) };
  await assert.rejects(reportDivergence(broken, diverged), diverged);
});
