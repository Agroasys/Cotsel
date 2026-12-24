import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { id } from 'ethers';

const require = createRequire(import.meta.url);
const { orderEscrowV2Interface } = require('../lib/abi.js');
const { orderEscrowV2Observation } = require('../lib/orderEscrowV2Projection.js');
const { createIndexerCoverageRead } = require('../lib/probeServer.js');
const address = '0x0000000000000000000000000000000000000011';
const anotherAddress = '0x0000000000000000000000000000000000000022';
const block = { height: 15, hash: id('block'), timestamp: 1800504000000 };
const tx = id('tx');
const key = id('order');

function log(event, args) {
  return {
    ...orderEscrowV2Interface.encodeEventLog(orderEscrowV2Interface.getEvent(event), args),
    address,
    logIndex: 4,
    transactionIndex: 2,
  };
}

test('an observation has no legacy trade identity and preserves exact uint256 amounts', () => {
  const amount = 2n ** 240n;
  const funding = log('OrderFunded', [key, id('agreement'), id('policy'), amount]);
  const row = orderEscrowV2Observation(31337, address, block, funding, tx);
  assert.equal(row.id, `31337:${address}:${tx}-4`);
  assert.equal(row.orderKey, key);
  assert.equal(row.parameters.amount, amount.toString());
  assert.equal(row.parameters.agreement, id('agreement'));
  assert.equal(row.blockHash, block.hash);
  assert.throws(
    () => orderEscrowV2Observation(31337, anotherAddress, block, funding, tx),
    /unbound deployment/,
  );
  assert.notEqual(orderEscrowV2Observation(84532, address, block, funding, tx).id, row.id);
});

test('only order-scoped containment uses the converted order key', () => {
  const orderProtection = log('OrderProtectionChanged', [2, BigInt(key), true, anotherAddress]);
  const claimsProtection = log('OrderProtectionChanged', [1, 0, true, anotherAddress]);
  assert.equal(orderEscrowV2Observation(31337, address, block, orderProtection, tx).orderKey, key);
  assert.equal(
    orderEscrowV2Observation(31337, address, block, claimsProtection, tx).orderKey,
    null,
  );
});

test('v2 coverage explicitly identifies the protocol, and the legacy response is preserved', async () => {
  const read = async () => ({ height: block.height, hash: block.hash });
  const rail = { chainId: 31337, contractAddress: address };
  const legacy = await createIndexerCoverageRead(rail, read)();
  const v2 = await createIndexerCoverageRead({ ...rail, protocolVersion: 'order_v2' }, read)();
  assert.deepEqual(v2, { ...legacy, protocolVersion: 'order_v2' });
  assert.equal(legacy.protocolVersion, undefined);
});
