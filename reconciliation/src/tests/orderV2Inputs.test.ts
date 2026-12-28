import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { connectWitnesses, describeError } from '../order-v2-inputs';

test('the reason of a failed RPC request does not contain its address', async (t) => {
  const server = createServer((_request, response) => {
    response.statusCode = 401;
    response.end('no');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const [provider] = connectWitnesses([new URL(`http://127.0.0.1:${port}/v2/provider-key`)], 1n);
  t.after(() => provider.destroy());
  const error = await provider.getBlock('finalized').then(
    () => assert.fail('the request was accepted'),
    (reason: Error) => reason,
  );
  assert.match(error.message, /provider-key/);
  assert.doesNotMatch(describeError(error), /provider-key|127\.0\.0\.1/);
  assert.match(describeError(error), /401/);
});

test('a reason of this service is kept as it is', () => {
  assert.equal(describeError(new Error('The witnesses differ')), 'The witnesses differ');
  assert.equal(describeError('text'), 'unknown error');
});
