import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(new URL('../../gateway/package.json', import.meta.url));
const yaml = require('js-yaml');

test('every runtime Compose source has unambiguous mapping keys', () => {
  for (const filename of [
    'docker-compose.services.yml',
    'docker-compose.migrations.yml',
    'docker-compose.indexer.yml',
    'docker-compose.gateway.yml',
    'docker-compose.relayer.yml',
  ]) {
    const source = readFileSync(new URL(`../../${filename}`, import.meta.url), 'utf8');
    assert.doesNotThrow(
      () => yaml.load(source),
      `Invalid or duplicated runtime configuration in ${filename}`,
    );
  }
});

test('Compose and its example pass every Order Escrow V2 setting that Treasury reads', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const names = [
    ...new Set(read('treasury/src/config.ts').match(/TREASURY_ORDER_ESCROW_V2_[A-Z_]+/g)),
  ];
  const { environment } = yaml.load(read('docker-compose.services.yml')).services.treasury;
  assert.equal(names.length, 4);
  for (const name of names) {
    assert.equal(environment[name], `\${${name}:-}`);
    assert.match(read('env/treasury.env.example'), new RegExp(`^${name}=$`, 'm'));
  }
});

test('Compose and its example pass every order escrow setting that the Gateway reads', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const source = read('gateway/src/config/gaslessEnvironment.ts');
  const names = [...new Set(source.match(/GATEWAY_ORDER_(?:ESCROW_)?V2_[A-Z_]+/g))];
  const { environment } = yaml.load(read('docker-compose.gateway.yml')).services.gateway;
  assert.equal(names.length, 4);
  for (const name of names) {
    assert.equal(environment[name], `\${${name}:-}`);
    assert.match(read('.env.runtime.example'), new RegExp(`^${name}=$`, 'm'));
  }
});

test('release-gate database integration jobs retain valid service wiring', () => {
  const workflow = yaml.load(
    readFileSync(new URL('../../.github/workflows/release-gate.yml', import.meta.url), 'utf8'),
  );
  assert.ok(
    workflow.jobs.gateway.env.SETTLEMENT_ACTIVITY_DATABASE_URL,
    'Gateway PostgreSQL regressions must not become skipped tests',
  );
  assert.equal(workflow.jobs.oracle.env.RUN_ORACLE_DISPATCH_POSTGRES, 'true');
  assert.ok(workflow.jobs.contracts.env.COHORT_TEST_POSTGRES_URL);
  const contractCheckout = workflow.jobs.contracts.steps.find((step) => step.name === 'Checkout');
  assert.equal(
    contractCheckout.with['fetch-depth'],
    0,
    'The required application rollback proof needs its pinned compatibility commit',
  );
  for (const job of ['gateway', 'oracle', 'contracts']) {
    assert.ok(workflow.jobs[job].services.postgres.image.includes('@sha256:'));
    assert.ok(workflow.jobs[job].services.postgres.ports.includes('5432:5432'));
  }
});
