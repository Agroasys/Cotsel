// SPDX-License-Identifier: Apache-2.0
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { manifestBytes } = require('./reconciliationEvidence');
const { ORDER_RUN_SCHEMA, verifyOrderRun } = require('./orderRunEvidence');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const keys = new Map([['run-key', publicKey]]);
const codehash = `0x${'c'.repeat(64)}`;
const deployment = { chainId: 84532, escrowAddress: `0x${'A'.repeat(40)}`, codehash };
const manifest = {
  schemaVersion: ORDER_RUN_SCHEMA,
  runKey: 'order-v2-1',
  keyId: 'run-key',
  chainId: '84532',
  escrowAddress: `0x${'a'.repeat(40)}`,
  codehash,
  fundingExport: { exportId: 'export-1', cutoff: '2026-12-29T12:00:00.000Z' },
  orders: [{ orderKey: `0x${'2'.repeat(64)}`, result: 'not_reconciled' }],
};
const row = (signed = manifest, changes = {}) => ({
  run_key: 'order-v2-1',
  key_id: 'run-key',
  manifest: signed,
  signature: crypto.sign('sha256', manifestBytes(signed), privateKey).toString('base64'),
  ...changes,
});

test('a genuine run of this deployment is accepted', () => {
  assert.deepEqual(verifyOrderRun(row(), keys, deployment), { ok: true, manifest });
});

test('every other run is refused with its reason', () => {
  const improved = { ...manifest, orders: [{ ...manifest.orders[0], result: 'reconciled' }] };
  const cases = [
    ['unsigned', row(manifest, { manifest: null })],
    ['unsigned', row(manifest, { signature: null })],
    ['unknown_key', row(manifest, { key_id: 'other' })],
    ['bad_signature', row(manifest, { manifest: improved })],
    ['bad_signature', row(manifest, { manifest: { ...manifest, count: undefined, n: NaN } })],
    ['manifest_invalid', row({ ...manifest, schemaVersion: 'other' })],
    ['manifest_invalid', row(manifest, { run_key: 'order-v2-2' })],
    ['manifest_invalid', row({ ...manifest, fundingExport: undefined })],
    ['manifest_invalid', row({ ...manifest, fundingExport: { exportId: 'export-1' } })],
    ['other_deployment', row({ ...manifest, chainId: '1' })],
    ['other_deployment', row({ ...manifest, escrowAddress: `0x${'b'.repeat(40)}` })],
    ['other_deployment', row({ ...manifest, codehash: `0x${'d'.repeat(64)}` })],
    ['other_deployment', row({ ...manifest, codehash: undefined })],
  ];
  for (const [reason, given] of cases)
    assert.deepEqual(verifyOrderRun(given, keys, deployment), { ok: false, reason });
});
