import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadStrictRuntimeEnv } from './strict-runtime-env.mjs';
import { assertCohortCheckout } from './contract-cohort-history.mjs';
import { sha256Bytes } from './cohort-archive-object.mjs';

const COMPONENTS = {
  'indexer-pipeline': 'indexer-pipeline',
  'indexer-graphql': 'indexer-graphql',
  'indexer-migrate': 'indexer-pipeline',
  'relayer-migrate': 'relayer',
  'auth-migrate': 'auth',
  'gateway-migrate': 'gateway',
  'oracle-migrate': 'oracle',
  'treasury-migrate': 'treasury',
  'ricardian-migrate': 'ricardian',
  'reconciliation-migrate': 'reconciliation',
};
const DB_KEYS = {
  auth: 'AUTH_DB_NAME',
  gateway: 'GATEWAY_DB_NAME',
  oracle: 'ORACLE_DB_NAME',
  treasury: 'TREASURY_DB_NAME',
  ricardian: 'RICARDIAN_DB_NAME',
  reconciliation: 'RECONCILIATION_DB_NAME',
  indexer: 'INDEXER_DB_NAME',
};

export function assertCohortConsumerAbi(cohort, archivedAbiBytes, consumerArtifact) {
  assert.ok(Buffer.isBuffer(archivedAbiBytes), 'Verified archived ABI bytes are required');
  assert.equal(
    sha256Bytes(archivedAbiBytes),
    cohort.manifest.contract.abiSha256,
    'Archived ABI digest differs',
  );
  assert.deepEqual(
    consumerArtifact.abi,
    JSON.parse(archivedAbiBytes.toString('utf8')),
    'Consumer ABI differs from the original contract cohort',
  );
}

export function assertCohortRuntimeBindings(cohort, values) {
  const { configuration: config, manifest } = cohort;
  for (const prefix of ['GATEWAY', 'ORACLE', 'TREASURY', 'RECONCILIATION', 'RELAYER']) {
    assert.equal(
      values.get(`${prefix}_CHAIN_ID`),
      String(config.chainId),
      `${prefix} chain differs from its original cohort`,
    );
    assert.equal(
      values.get(`${prefix}_ESCROW_ADDRESS`)?.toLowerCase(),
      config.contractAddress.toLowerCase(),
      `${prefix} contract differs from its original cohort`,
    );
    assert.equal(
      values.get(`${prefix}_USDC_ADDRESS`)?.toLowerCase(),
      config.tokenAddress.toLowerCase(),
      `${prefix} USDC token differs`,
    );
  }
  assert.equal(values.get('INDEXER_CHAIN_ID'), String(config.chainId));
  assert.equal(
    values.get('INDEXER_CONTRACT_ADDRESS')?.toLowerCase(),
    config.contractAddress.toLowerCase(),
  );
  assert.equal(values.get('INDEXER_START_BLOCK'), String(manifest.contract.deploymentBlock));
  for (const [component, key] of Object.entries(DB_KEYS))
    assert.equal(values.get(key), config.databases[component], `${component} database differs`);
  for (const [component, key] of [
    ['oracle', 'ORACLE_KMS_EXPECTED_ADDRESS'],
    ['relayer', 'RELAYER_KMS_EXPECTED_ADDRESS'],
  ])
    assert.equal(
      values.get(key)?.toLowerCase(),
      config.signers[component].toLowerCase(),
      `${component} signer differs`,
    );
  assert.equal(
    values.get('ORACLE_SIGNER_CUSTODY_MODE'),
    'kms',
    'Cohort materialization requires the supported direct-KMS Oracle route',
  );
  for (const key of ['GATEWAY_NEW_TRADE_INTAKE_PAUSED', 'RELAYER_NEW_TRADE_INTAKE_PAUSED'])
    assert.equal(values.get(key), 'true', 'Materialization cannot resume intake');
  const signerUrl = values.get('GATEWAY_GASLESS_MANAGED_SIGNER_URL');
  if (signerUrl)
    assert.equal(
      new URL(signerUrl).origin,
      new URL(config.endpoints.relayer).origin,
      'Gateway signer transport belongs to another cohort',
    );
}

/** Transform a fully rendered Compose model. No build, shared network, public DB port or mutable image remains. */
export function pinCohortCompose(cohort, rendered, publishedPorts = {}) {
  const { configuration: config, manifest } = cohort;
  const result = structuredClone(rendered);
  result.name = `cohort-${config.namespace}`;
  for (const volume of Object.values(result.volumes ?? {})) {
    assert.ok(!volume.external, 'External volumes cannot isolate contract cohorts');
    delete volume.name;
    volume.labels = {
      'cotsel.chain': String(config.chainId),
      'cotsel.contract': config.contractAddress.toLowerCase(),
      'cotsel.abi': manifest.contract.abiSha256,
    };
  }
  for (const network of Object.values(result.networks ?? {})) {
    assert.ok(!network.external, 'External networks cannot isolate contract cohorts');
    delete network.name;
  }
  const usedPorts = new Set();
  for (const [name, service] of Object.entries(result.services)) {
    assert.ok(
      !service.container_name && !service.network_mode,
      'Fixed containers and host networks cannot isolate cohorts',
    );
    delete service.build;
    delete service.ports;
    const artifact = manifest.artifacts.find((entry) => entry.name === (COMPONENTS[name] ?? name));
    if (artifact) service.image = artifact.reference;
    assert.match(
      service.image ?? '',
      /@sha256:[a-f0-9]{64}$/,
      `Service ${name} has no immutable image`,
    );
    if (service.environment && ['relayer', 'relayer-migrate'].includes(name))
      service.environment.DB_NAME = config.databases.relayer;
    if (publishedPorts[name] !== undefined) {
      assert.ok(
        ['gateway', 'indexer-graphql'].includes(name),
        'Only cohort application listeners may be published',
      );
      const port = publishedPorts[name];
      assert.ok(
        Number.isInteger(port) && port >= 1024 && port <= 65535 && !usedPorts.has(port),
        'Published ports must be unique and bounded',
      );
      usedPorts.add(port);
      const target = Number(service.environment.PORT ?? service.environment.GQL_PORT);
      assert.ok(Number.isInteger(target) && target > 0 && target <= 65535);
      service.ports = [{ host_ip: '127.0.0.1', published: String(port), target, protocol: 'tcp' }];
    }
  }
  assert.ok(result.services['postgres-relayer-init'], 'Relayer database bootstrap is required');
  if (result.services.relayer) {
    const origin = new URL(config.endpoints.relayer);
    assert.equal(
      Number(origin.port || 443),
      Number(result.services.relayer.environment.PORT),
      'Relayer origin port differs from its certificate-verified listener',
    );
    result.services.relayer.networks ??= { default: {} };
    for (const [name, network] of Object.entries(result.services.relayer.networks)) {
      result.services.relayer.networks[name] = {
        ...(network ?? {}),
        aliases: [...(network?.aliases ?? []), origin.hostname],
      };
    }
  }
  return result;
}

function escapedCompose(value) {
  if (typeof value === 'string') return value.replaceAll('$', '$$');
  if (Array.isArray(value)) return value.map(escapedCompose);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, escapedCompose(item)]),
    );
  return value;
}

export function assertExistingCohortVolumeLabels(cohort, labels) {
  assert.equal(
    labels?.['cotsel.chain'],
    String(cohort.configuration.chainId),
    'Existing volume chain binding differs',
  );
  assert.equal(
    labels?.['cotsel.contract'],
    cohort.configuration.contractAddress.toLowerCase(),
    'Existing volume cannot be reassigned to another contract',
  );
  assert.equal(
    labels?.['cotsel.abi'],
    cohort.manifest.contract.abiSha256,
    'Existing volume ABI binding differs',
  );
}

function verifyExistingVolumes(cohort, compose) {
  const list = spawnSync('docker', ['volume', 'ls', '--format', '{{.Name}}'], { encoding: 'utf8' });
  assert.equal(
    list.status,
    0,
    'Docker volume identity cannot be verified; do not activate this cohort',
  );
  const existing = new Set(list.stdout.trim().split('\n'));
  for (const name of Object.keys(compose.volumes ?? {})) {
    const volume = `${compose.name}_${name}`;
    if (!existing.has(volume)) continue;
    const inspect = spawnSync(
      'docker',
      ['volume', 'inspect', volume, '--format', '{{json .Labels}}'],
      { encoding: 'utf8' },
    );
    assert.equal(inspect.status, 0, 'Existing volume identity could not be read');
    assertExistingCohortVolumeLabels(cohort, JSON.parse(inspect.stdout));
  }
}

/** Prepare files only. Activation and HTTPS edge attachment require the separate reviewed deployment. */
export function materializeContractCohort(
  cohort,
  { checkout, envFile, outputDirectory, publishedPorts, abiBytes },
) {
  assertCohortCheckout(cohort, checkout);
  assertCohortConsumerAbi(
    cohort,
    abiBytes,
    JSON.parse(readFileSync(path.join(checkout, 'indexer/src/abi/AgroasysEscrow.json'), 'utf8')),
  );
  assert.ok(
    [checkout, envFile, outputDirectory].every(path.isAbsolute),
    'Materialization requires absolute paths',
  );
  const profile = loadStrictRuntimeEnv({
    envFile,
    schemaFile: path.join(checkout, '.env.runtime.example'),
  });
  assert.equal(
    cohort.configuration.schemaVersion,
    'cotsel.isolated-contract-cohort.v2',
    'Materialization requires a decision-bound incident runtime configuration digest',
  );
  assert.equal(
    profile.redactedConfigSha256,
    cohort.configuration.runtimeConfigurationSha256,
    'Runtime profile differs from the approved incident configuration',
  );
  assertCohortRuntimeBindings(cohort, profile.values);
  const render = spawnSync(
    'docker',
    [
      'compose',
      '--env-file',
      envFile,
      '-f',
      path.join(checkout, 'docker-compose.services.yml'),
      '--profile',
      'runtime',
      '--profile',
      'signer',
      'config',
      '--format',
      'json',
    ],
    {
      cwd: checkout,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...Object.fromEntries(profile.values) },
    },
  );
  assert.equal(
    render.status,
    0,
    'Compose rendering failed; inspect the reviewed profile without publishing secrets',
  );
  const compose = pinCohortCompose(cohort, JSON.parse(render.stdout), publishedPorts);
  verifyExistingVolumes(cohort, compose);
  mkdirSync(outputDirectory, { recursive: false, mode: 0o700 });
  // The existing local bootstrap SQL is pinned to cotsel_relayer. Specialize its validated database identifier only.
  const sql = readFileSync(
    path.join(checkout, 'postgres/init/20-relayer-database.sql'),
    'utf8',
  ).replaceAll('cotsel_relayer', cohort.configuration.databases.relayer);
  // Keep the reviewed runtime/migrator role names; only the database identity changes.
  const specialized = sql
    .replaceAll(`${cohort.configuration.databases.relayer}_app`, 'cotsel_relayer_app')
    .replaceAll(`${cohort.configuration.databases.relayer}_migrator`, 'cotsel_relayer_migrator');
  const bootstrap = path.join(outputDirectory, 'relayer-database.sql');
  writeFileSync(bootstrap, specialized, { flag: 'wx', mode: 0o600 });
  compose.services['postgres-relayer-init'].volumes = [
    {
      type: 'bind',
      source: bootstrap,
      target: '/bootstrap.sql',
      read_only: true,
      bind: { create_host_path: false },
    },
  ];
  writeFileSync(
    path.join(outputDirectory, 'compose.json'),
    JSON.stringify(escapedCompose(compose), null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  writeFileSync(
    path.join(outputDirectory, 'cohort.json'),
    JSON.stringify(
      {
        key: cohort.key,
        candidateIdentitySha256: cohort.candidateIdentitySha256,
        configuration: cohort.configuration,
        sourceCommit: cohort.manifest.source.commit,
        intakeEnabled: false,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  return {
    project: compose.name,
    composeFile: path.join(outputDirectory, 'compose.json'),
    intakeEnabled: false,
    deploymentPerformed: false,
  };
}
