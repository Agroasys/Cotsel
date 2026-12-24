'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { attestOrderContainment, readOrderContainment } = require('./orderContainment');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const signer = {
  keyId: 'lookup-key',
  sign: async (bytes) => crypto.sign('sha256', bytes, privateKey),
};
const order = {
  chainId: 84532,
  escrowAddress: `0x${'1'.repeat(40)}`,
  orderKey: `0x${'2'.repeat(64)}`,
};
const incident = { incidentReference: 'RECON-20261223-0A1B2C3D', state: 'CONTAINED' };
const options = {
  challenge: 'a'.repeat(64),
  publicKeys: new Map([[signer.keyId, publicKey]]),
  now: 1_900_000_000_000,
};

test('a signed answer names the incident, or says that there is none', async () => {
  for (const containment of [incident, null])
    assert.deepEqual(
      readOrderContainment(
        await attestOrderContainment(order, containment, { ...options, signer }),
        order,
        options,
      ),
      containment,
    );
});

test('an answer for another question, order, key or time is refused', async () => {
  const clear = await attestOrderContainment(order, null, { ...options, signer });
  const read = (response, asked = order, changes = {}) =>
    assert.throws(
      () => readOrderContainment(response, asked, { ...options, ...changes }),
      /does not verify/,
    );
  read(clear, { ...order, chainId: 1 });
  read(clear, { ...order, escrowAddress: `0x${'3'.repeat(40)}` });
  read(clear, { ...order, orderKey: `0x${'4'.repeat(64)}` });
  read(clear, order, { challenge: 'b'.repeat(64) });
  read(clear, order, { publicKeys: new Map() });
  read(clear, order, { now: options.now + 30_001 });
  read(clear, order, { now: options.now - 5_001 });
});

test('a missing or changed answer never counts as clear', async () => {
  const contained = await attestOrderContainment(order, incident, { ...options, signer });
  const { payload } = contained;
  for (const response of [
    null,
    {},
    { error: 'containment_not_found' },
    { ...contained, payload: { ...payload, containment: null } },
    { ...contained, payload: { ...payload, containment: undefined } },
    { ...contained, signature: 'AAAA' },
    { ...contained, signature: undefined },
  ])
    assert.throws(() => readOrderContainment(response, order, options), /does not verify/);
});
