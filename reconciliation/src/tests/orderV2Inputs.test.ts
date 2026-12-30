import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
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

test('an address in the message of this service or of the argument parser is left out', () => {
  for (const address of ['http://127.0.0.1:1/graphql?token=key', 'HTTPS://rpc.example.test/v2/key'])
    assert.equal(
      describeError(new Error(`Unexpected argument '${address}'. It is not allowed`)),
      "Unexpected argument '[endpoint]'. It is not allowed",
    );
});

test('no command of version 2 prints the message of an error by itself', () => {
  const source = path.join(__dirname, '..');
  const commands = readdirSync(source).filter((name) => /^order-.*-cli\.ts$/.test(name));
  assert.ok(commands.length >= 4);
  for (const name of commands)
    assert.doesNotMatch(readFileSync(path.join(source, name), 'utf8'), /error\.message/, name);
});
