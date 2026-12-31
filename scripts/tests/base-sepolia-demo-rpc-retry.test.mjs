import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemoRpc } from '../verify-base-sepolia-demo-rpc.mjs';

function fixture(responses) {
  const calls = [],
    waits = [];
  const rpc = createDemoRpc(
    0,
    async (url, opts) => {
      const req = JSON.parse(opts.body);
      calls.push([url, req.method, req.params]);
      const next = responses.shift();
      return typeof next === 'function' ? next(req) : next;
    },
    async (delay) => {
      waits.push(delay);
    },
  );
  return { rpc, calls, waits };
}
const limited = (retry = '1') =>
  new Response('', { status: 429, headers: { 'retry-after': retry } });
const good = ({ id }) => Response.json({ id, jsonrpc: '2.0', result: '0x14a34' });
test('429 retries the same read on the same witness after the provider delay', async () => {
  const { rpc, calls, waits } = fixture([limited('4'), good]);
  assert.equal(await rpc('eth_chainId', []), '0x14a34');
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls.length, 2);
  assert.ok(waits[0] >= 4000);
});
test('persistent throttling is bounded and an excessive retry-after fails closed', async () => {
  const { rpc, calls } = fixture(Array.from({ length: 5 }, () => limited()));
  await assert.rejects(rpc('eth_chainId', []), /429/);
  assert.equal(calls.length, 3);
  const slow = fixture([limited('999'), good]);
  await assert.rejects(slow.rpc('eth_chainId', []), /429/);
  assert.equal(slow.calls.length, 1);
});
test('never retry RPC errors, a mismatched response or a write', async () => {
  for (const response of [
    Response.json({ id: 1, jsonrpc: '2.0', error: { code: -32000 } }),
    ...[null, false, 0, ''].map((error) =>
      Response.json({ id: 1, jsonrpc: '2.0', result: '0x14a34', error }),
    ),
    Response.json({ id: 77, jsonrpc: '2.0', result: true }),
    new Response('', { status: 403 }),
  ]) {
    const { rpc, calls } = fixture([response, good]);
    await assert.rejects(rpc('eth_chainId', []));
    assert.equal(calls.length, 1);
  }
  const { rpc, calls } = fixture([limited(), good]);
  await assert.rejects(rpc('eth_sendRawTransaction', []));
  assert.equal(calls.length, 0);
});

test('a credential can select only the configured witness and never appears in a failure', async (t) => {
  const old = process.env.DEMO_TENDERLY_RPC_URL;
  t.after(() => {
    if (old === undefined) delete process.env.DEMO_TENDERLY_RPC_URL;
    else process.env.DEMO_TENDERLY_RPC_URL = old;
  });
  for (const input of [
    'https://other.invalid/token',
    'http://base-sepolia.gateway.tenderly.co/token',
    'bad secret',
  ]) {
    process.env.DEMO_TENDERLY_RPC_URL = input;
    assert.throws(() => createDemoRpc(0), /^Error: Invalid demo witness URL$/);
  }
  process.env.DEMO_TENDERLY_RPC_URL = 'https://base-sepolia.gateway.tenderly.co/example';
  let redirect;
  const first = createDemoRpc(0, async (url, options) => {
    redirect = options.redirect;
    throw new Error(url);
  });
  await assert.rejects(
    first('eth_chainId', []),
    /^Error: Demo witness 1 transport failed for eth_chainId$/,
  );
  assert.equal(redirect, 'error');
  const second = createDemoRpc(1, async (url, opts) => {
    assert.equal(url, 'https://84532.rpc.thirdweb.com');
    return good(JSON.parse(opts.body));
  });
  assert.equal(await second('eth_chainId', []), '0x14a34');
});
