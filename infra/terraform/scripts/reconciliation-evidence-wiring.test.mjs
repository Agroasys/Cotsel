// Cotsel#951: treasury refuses to start without verification keys whenever it
// reads the reconciliation database, and reconciliation must sign with the
// foundation's evidence key. Both are wired here, from the same key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const platform = join(root, 'staging-platform');
const read = (dir, file) => readFileSync(join(dir, file), 'utf8');
const KEY_ARN = 'data.terraform_remote_state.foundation.outputs.reconciliation_finding_key_arn';

const KEY_RING = `{ name = "RECONCILIATION_FINDING_PUBLIC_KEYS", value = jsonencode({ (${KEY_ARN}) = data.terraform_remote_state.foundation.outputs.reconciliation_finding_public_key }) }`;

test('every verifier gets the verification key ring from the foundation key', () => {
  // Treasury's gate, the gateway's unpause guard and the containment release
  // all verify runs. The oracle also reads that database, but only
  // containments, and never decides on findings.
  for (const file of [
    'runtime-treasury-ricardian.tf',
    'runtime-gateway-auth.tf',
    'runtime-oracle-reconciliation.tf',
  ]) {
    assert.ok(
      read(platform, file).includes(KEY_RING),
      `${file} lacks RECONCILIATION_FINDING_PUBLIC_KEYS`,
    );
  }
  // The gateway verifies over HTTP; it never holds a reconciliation database
  // identity (failure-domain isolation, oracle-kms-isolation-selftest).
  assert.doesNotMatch(read(platform, 'runtime-gateway-auth.tf'), /database\/reconciliation/u);
});

test('reconciliation signs with the same foundation key, through KMS', () => {
  const runtime = read(platform, 'runtime-oracle-reconciliation.tf');
  assert.ok(
    runtime.includes(`{ name = "RECONCILIATION_FINDING_SIGNER", value = "kms:\${${KEY_ARN}}" }`),
    'reconciliation must sign with kms:<foundation key ARN>',
  );
  assert.doesNotMatch(runtime, /RECONCILIATION_FINDING_SIGNING_KEY/u);
  const foundation = read(join(root, 'staging-foundation'), 'reconciliation-findings-key.tf');
  assert.match(foundation, /customer_master_key_spec\s+= "ECC_NIST_P256"/u);
  assert.match(foundation, /prevent_destroy = true/u);
});

test('reconciliation may read the signed order funding and nothing else there, and only when it is set', () => {
  const reader = read(join(root, 'staging-foundation'), 'order-v2-funding-reader.tf');
  assert.deepEqual(
    [...reader.matchAll(/actions\s+= (\[.*\])/gu)].map(([, actions]) => actions),
    ['["s3:GetObject"]', '["kms:Decrypt"]'],
  );
  assert.match(reader, /role\s+= aws_iam_role\.runtime_task\["reconciliation"\]\.name/u);
  assert.match(reader, /variable "order_v2_funding_source"[\s\S]*?default = null/u);
  // Nothing in the file exists without the source.
  assert.equal(
    reader.match(/^(?:data|resource) /gmu).length,
    reader.match(/count = var\.order_v2_funding_source == null \? 0 : 1/gu).length,
  );
  assert.match(
    read(platform, 'order-v2-variables.tf'),
    /variable "order_v2_reconciliation"[\s\S]*?default = null/u,
  );
});

test('the version 2 review gets every setting that the service requires', () => {
  const settings = readFileSync(
    join(root, '..', '..', 'reconciliation', 'src', 'orderV2Settings.ts'),
    'utf8',
  );
  const required = [...settings.matchAll(/required\('([A-Z_]+)'\)/gu)].map(([, name]) => name);
  assert.ok(required.length >= 10, 'the settings file no longer names its settings');
  const runtime = read(platform, 'runtime-oracle-reconciliation.tf');
  const block = /order_v2_reconciliation_environment = [\s\S]*?\n {2}\}/u.exec(runtime)[0];
  const set = [...block.matchAll(/^ {4}([A-Z_]+)\s+=/gmu)].map(([, name]) => name);
  // The second node carries a provider key, so it comes from the secret store.
  assert.deepEqual([...new Set(required)].sort(), [...set, 'WITNESS_RPC_URL'].sort());
  assert.match(runtime, /name = "RECONCILIATION_ORDER_ESCROW_V2_WITNESS_RPC_URL", valueFrom = /u);
  // An indexer follows one escrow. The one of version 1 can never answer for version 2.
  assert.match(block, /INDEXER_GRAPHQL_URL\s+= var\.order_v2_reconciliation\.indexer_graphql_url/u);
  assert.match(
    block,
    /INDEXER_COVERAGE_URL\s+= var\.order_v2_reconciliation\.indexer_coverage_url/u,
  );
  const refused = new RegExp(
    /!can\(regex\("(.*?)", lower\(value\)\)\)/u
      .exec(read(platform, 'order-v2-variables.tf'))[1]
      .replaceAll('\\\\', '\\'),
    'u',
  );
  const version1 = 'indexer-graphql.cotsel-staging.internal';
  for (const url of [
    `http://${version1}:4350/graphql`,
    `https://${version1}/`,
    `http://${version1}./x`,
  ])
    assert.match(url, refused);
  for (const url of [
    'http://indexer-graphql-v2.cotsel-staging.internal:4350/graphql',
    `http://v2.example/${version1}`,
  ])
    assert.doesNotMatch(url, refused);
});
