import assert from 'node:assert/strict';
import test from 'node:test';
import { require } from './batchFixture.mjs';

const { assertBatchExtendsCheckpoint, reportDivergence } = require('../lib/confirmedBlocks');
const { ChainDivergedError, assertCheckpointOnChain } = require('../lib/chainReadiness');
const { RpcUnavailableError } = require('../lib/rpc-preflight');
const hash = (digit) => '0x' + digit.repeat(64);
const block = (height, own, parent) => ({ height, hash: hash(own), parentHash: hash(parent) });

/** Runs the check against a chain that has the given hash at each height. */
async function check(t, { checkpoint, blocks, chain = {}, head = 16 }) {
  const read = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { method, params } = JSON.parse(body);
    if (method === 'eth_blockNumber')
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + head.toString(16) });
    const height = Number(params[0]);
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
    finalityConfirmationBlocks: 1,
  });
  return read;
}

test('adjacent blocks use parent links and one terminal hash check', async (t) => {
  const checkpoint = { height: 9, hash: hash('9') };
  const linked = [block(10, 'a', '9'), block(11, 'b', 'a')];
  const chain = { 9: hash('9'), 11: hash('b') };
  assert.deepEqual(await check(t, { checkpoint, blocks: linked, chain }), [11]);
  for (const blocks of [[block(10, 'a', 'f')], [block(10, 'a', '9'), block(11, 'b', 'f')]])
    await assert.rejects(check(t, { checkpoint, blocks, chain }), /parent hash/);
  await assert.rejects(
    check(t, { checkpoint, blocks: [block(10, 'a', 'f')], chain: { 9: hash('f') } }),
    ChainDivergedError,
  );
});

test('each disconnected segment must end on the confirmed chain', async (t) => {
  const checkpoint = { height: 9, hash: hash('9') };
  const blocks = [block(12, 'c', 'b'), block(15, 'f', 'e')];
  const chain = { 9: hash('9'), 12: hash('c'), 15: hash('f') };
  assert.deepEqual(await check(t, { checkpoint, blocks, chain }), [9, 12, 15]);
  await assert.rejects(
    check(t, { checkpoint, blocks, chain: { ...chain, 9: hash('0') } }),
    ChainDivergedError,
  );
  for (const height of [12, 15])
    await assert.rejects(
      check(t, { checkpoint, blocks, chain: { ...chain, [height]: hash('0') } }),
      (error) => !(error instanceof ChainDivergedError) && /batch hash/.test(error.message),
    );
  await assert.rejects(check(t, { checkpoint, blocks, chain: {} }), RpcUnavailableError);
  await assert.rejects(check(t, { checkpoint, blocks, chain, head: 15 }), RpcUnavailableError);
  for (const invalid of [
    [blocks[0], blocks[0]],
    [blocks[1], blocks[0]],
    [block(9, '9', '8')],
    [block(4, '4', '3')],
  ])
    await assert.rejects(check(t, { checkpoint, blocks: invalid, chain }), /height/);
});

test('first start and rewind markers still require a verified batch end', async (t) => {
  for (const checkpoint of [null, { height: 9, hash: '0x' }])
    assert.deepEqual(
      await check(t, { checkpoint, blocks: [block(10, 'a', '9')], chain: { 10: hash('a') } }),
      [10],
    );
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
  const holds = [];
  const evidence = { query: async (_sql, [reason]) => holds.push(reason) };
  const raised = [];
  const alerts = { chainDiverged: async (reason) => void raised.push(reason) };
  const diverged = new ChainDivergedError('block 9 left the chain');
  const lagging = new RpcUnavailableError('behind');
  await assert.rejects(reportDivergence(alerts, lagging, evidence), lagging);
  assert.deepEqual(raised, []);
  assert.deepEqual(holds, []);
  await assert.rejects(reportDivergence(alerts, diverged, evidence), diverged);
  assert.deepEqual(raised, ['block 9 left the chain']);
  const broken = { chainDiverged: async () => Promise.reject(new Error('outbox down')) };
  await assert.rejects(reportDivergence(broken, diverged, evidence), diverged);
  assert.deepEqual(holds, [diverged.message, diverged.message]);
});
