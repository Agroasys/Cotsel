import './helpers/reconciliationEnv';
import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../config';
import { configuredOrderV2Review } from '../orderV2Settings';
import { exportKeys, fundingScope, orderKeyOf } from './helpers/fundingExport';

const address = (digit: string) => `0x${digit.repeat(40)}`;
const publicKey = exportKeys.get('application-key')!.export({ format: 'der', type: 'spki' });
const complete: Record<string, string> = {
  ADDRESS: fundingScope.escrowAddress,
  CODEHASH: orderKeyOf('4'),
  DEPLOYMENT_BLOCK: '5',
  GOVERNANCE_SOURCE: address('6'),
  GOVERNANCE_CODEHASH: orderKeyOf('7'),
  WITNESS_RPC_URL: 'https://witness.example.test',
  INDEXER_GRAPHQL_URL: 'http://indexer-graphql:4350/graphql',
  INDEXER_COVERAGE_URL: 'http://indexer-pipeline:3000/coverage',
  FUNDING_BUCKET: 'exports',
  FUNDING_REGION: 'local',
  FUNDING_PUBLIC_KEYS: JSON.stringify({ 'application-key': publicKey.toString('base64') }),
};
function configured(changes: Record<string, string | undefined>, profile = 'local') {
  const saved = { ...process.env };
  try {
    for (const [name, value] of Object.entries({ ...complete, ...changes }))
      if (value !== undefined) process.env[`RECONCILIATION_ORDER_ESCROW_V2_${name}`] = value;
    process.env.COTSEL_ENVIRONMENT = profile;
    if (profile !== 'local') process.env.NODE_ENV = 'production';
    return configuredOrderV2Review(config);
  } finally {
    process.env = saved;
  }
}

test('version 2 is reviewed only when its escrow is configured, with all of its settings', () => {
  assert.equal(configured({ ADDRESS: undefined }), null);
  const input = configured({})!.settings.input;
  assert.equal(input.deployment.escrow, fundingScope.escrowAddress);
  assert.equal(input.graphql.hostname, 'indexer-graphql');
  for (const name of Object.keys(complete))
    if (name !== 'ADDRESS')
      assert.throws(() => configured({ [name]: undefined }), /missing/i, `${name} is optional`);
  assert.throws(() => configured({ FUNDING_PUBLIC_KEYS: '{}' }), /names no key/);
});

test('a witness must use TLS, and a storage stand-in works in the local profile only', () => {
  assert.throws(() => configured({ WITNESS_RPC_URL: 'http://witness.example.test' }), /endpoint/);
  const FUNDING_ENDPOINT = 'http://127.0.0.1:9000';
  assert.ok(configured({ FUNDING_ENDPOINT }));
  assert.throws(() => configured({ FUNDING_ENDPOINT }, 'staging'), /refused outside/);
  assert.ok(configured({}, 'staging'));
});
