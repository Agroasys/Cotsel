import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createContractCohortDirectory } from '../lib/contract-cohort-directory.mjs';
import { createContractCohortRoutingServer } from '../lib/contract-cohort-routing.mjs';
import { assertSupportedCohortContract } from '../lib/contract-cohort-protocol.mjs';
import {
  assertCohortRuntimeBindings,
  assertExistingCohortVolumeLabels,
  pinCohortCompose,
} from '../lib/contract-cohort-materializer.mjs';
import { cohortRollbackFixture } from './helpers/cohortRollbackFixture.mjs';

async function fixture() {
  const { record, readObject } = cohortRollbackFixture();
  return Promise.all(
    Object.values(record.cohorts).map(async (cohort) => ({
      manifest: JSON.parse((await readObject(cohort.manifest.object)).toString()),
      configuration: JSON.parse((await readObject(cohort.configuration.object)).toString()),
    })),
  );
}

test('cohort preparation refuses a relayer database name that runtime cannot start', async () => {
  const cohorts = await fixture();
  cohorts[0].configuration.databases.relayer = 'old_gateway';
  assert.throws(() => createContractCohortDirectory(cohorts), /relayer database/);
});

test('an ABI-compatible but reordered historical trade enum cannot silently change exposure semantics', () => {
  assertSupportedCohortContract(
    'enum TradeStatus { LOCKED, IN_TRANSIT, ARRIVAL_CONFIRMED, FROZEN, CLOSED }',
  );
  assert.throws(
    () =>
      assertSupportedCohortContract(
        'enum TradeStatus { LOCKED, IN_TRANSIT, ARRIVAL_CONFIRMED, CLOSED, FROZEN }',
      ),
    /unsupported/,
  );
});

test('routing requires original chain and contract even when both cohorts contain trade 1', async () => {
  const cohorts = await fixture();
  const directory = createContractCohortDirectory(cohorts);
  const routes = cohorts.map(({ configuration: c }) =>
    directory.routeExistingTrade({
      chainId: c.chainId,
      contractAddress: c.contractAddress,
      tradeId: '1',
    }),
  );
  assert.notEqual(routes[0].endpoints.gateway, routes[1].endpoints.gateway);
  assert.notEqual(routes[0].contractAddress, routes[1].contractAddress);
  const rollbackApplication = createContractCohortDirectory([...cohorts].reverse());
  assert.deepEqual(
    rollbackApplication.routeExistingTrade({ ...routes[0], tradeId: '1' }),
    routes[0],
  );
  assert.throws(() => directory.routeExistingTrade({ tradeId: '1' }), /chain ID/);
  assert.throws(
    () => directory.routeExistingTrade({ ...routes[0], contractAddress: '0x' + '9'.repeat(40) }),
    /unavailable/,
  );
  assert.throws(() => directory.routeNewTrade(), /stopped/);
  assert.throws(() => {
    directory.cohorts[0].configuration.contractAddress = routes[1].contractAddress;
  }, TypeError);
});

test('read-only discovery serves original routes and refuses financial proxying or intake', async () => {
  const directory = createContractCohortDirectory(await fixture());
  const server = createContractCohortRoutingServer(directory);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const { configuration: c } of directory.cohorts) {
      const response = await fetch(`${base}/v1/cohorts/${c.chainId}/${c.contractAddress}/trades/1`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).endpoints.gateway, c.endpoints.gateway);
    }
    assert.equal((await fetch(`${base}/v1/intake`)).status, 503);
    assert.equal((await fetch(`${base}/v1/cohorts/84532/invalid/trades/1`)).status, 404);
    assert.equal(
      (await fetch(`${base}/v1/intake`, { method: 'POST', body: 'must not forward' })).status,
      405,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('materialized stacks pin images and isolated labeled volumes without public database ports', async () => {
  const directory = createContractCohortDirectory(await fixture());
  const cohort = directory.cohorts[0];
  const pinned = 'postgres@sha256:' + 'a'.repeat(64);
  const rendered = {
    services: {
      postgres: { image: pinned, ports: ['5432:5432'] },
      'postgres-relayer-init': { image: pinned },
      gateway: { build: { context: '.' }, environment: { PORT: '3002' }, ports: ['3002:3002'] },
      'relayer-migrate': { build: {}, environment: { DB_NAME: 'cotsel_relayer' } },
    },
    volumes: { 'postgres-data': { name: 'shared-database' } },
    networks: { default: { name: 'shared-default' } },
  };
  const compose = pinCohortCompose(cohort, rendered, { gateway: 13002 });
  assert.equal(compose.name, 'cohort-' + cohort.configuration.namespace);
  assert.equal(compose.services.postgres.ports, undefined);
  assert.equal(compose.services.gateway.build, undefined);
  assert.equal(
    compose.services.gateway.image,
    cohort.manifest.artifacts.find((a) => a.name === 'gateway').reference,
  );
  assert.equal(compose.services.gateway.ports[0].host_ip, '127.0.0.1');
  assert.equal(
    compose.services['relayer-migrate'].environment.DB_NAME,
    cohort.configuration.databases.relayer,
  );
  assert.equal(compose.volumes['postgres-data'].name, undefined);
  assert.equal(compose.networks.default.name, undefined);
  assertExistingCohortVolumeLabels(cohort, compose.volumes['postgres-data'].labels);
  assert.throws(
    () =>
      assertExistingCohortVolumeLabels(
        directory.cohorts[1],
        compose.volumes['postgres-data'].labels,
      ),
    /binding|reassigned/,
  );
  assert.throws(
    () => pinCohortCompose(cohort, { ...rendered, volumes: { shared: { external: true } } }),
    /External volumes/,
  );
  assert.throws(
    () => pinCohortCompose(cohort, { ...rendered, networks: { shared: { external: true } } }),
    /External networks/,
  );
});

test('runtime profile cannot silently retarget a consumer, signer, database or intake state', async () => {
  const cohort = createContractCohortDirectory(await fixture()).cohorts[0];
  const c = cohort.configuration;
  const values = new Map([
    ...['GATEWAY', 'ORACLE', 'TREASURY', 'RECONCILIATION', 'RELAYER'].flatMap((p) => [
      [`${p}_CHAIN_ID`, String(c.chainId)],
      [`${p}_ESCROW_ADDRESS`, c.contractAddress],
      [`${p}_USDC_ADDRESS`, c.tokenAddress],
    ]),
    ['INDEXER_CHAIN_ID', String(c.chainId)],
    ['INDEXER_CONTRACT_ADDRESS', c.contractAddress],
    ['INDEXER_START_BLOCK', String(cohort.manifest.contract.deploymentBlock)],
    ...['auth', 'gateway', 'oracle', 'treasury', 'ricardian', 'reconciliation', 'indexer'].map(
      (p) => [`${p.toUpperCase()}_DB_NAME`, c.databases[p]],
    ),
    ['ORACLE_KMS_EXPECTED_ADDRESS', c.signers.oracle],
    ['RELAYER_KMS_EXPECTED_ADDRESS', c.signers.relayer],
    ['ORACLE_SIGNER_CUSTODY_MODE', 'kms'],
    ['GATEWAY_NEW_TRADE_INTAKE_PAUSED', 'true'],
    ['RELAYER_NEW_TRADE_INTAKE_PAUSED', 'true'],
  ]);
  assertCohortRuntimeBindings(cohort, values);
  for (const [key, value] of [
    ['ORACLE_ESCROW_ADDRESS', '0x' + '9'.repeat(40)],
    ['GATEWAY_DB_NAME', 'another_database'],
    ['ORACLE_KMS_EXPECTED_ADDRESS', '0x' + '8'.repeat(40)],
    ['GATEWAY_NEW_TRADE_INTAKE_PAUSED', 'false'],
  ]) {
    const changed = new Map(values);
    changed.set(key, value);
    assert.throws(() => assertCohortRuntimeBindings(cohort, changed));
  }
});
