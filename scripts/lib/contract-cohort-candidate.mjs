import assert from 'node:assert/strict';
import { validateRecoveryModuleArchives } from './recovery-module-evidence.mjs';
import { readCandidateSource, candidateSourceFile } from './release-candidate-source.mjs';
import { candidateIdentityDigest } from './release-candidate-manifest.mjs';
import { validateEvidenceIndex, assertEvidenceIndexComplete } from './release-evidence-index.mjs';
import { CANDIDATE_ID_PATTERN, TX_HASH_PATTERN } from './release-evidence-validation.mjs';
import { exactKeys, resolveArchiveObject, utcTimestamp } from './cohort-archive-object.mjs';
import { assertRedactedRuntimeConfiguration } from './strict-runtime-env.mjs';

const ENDPOINTS = ['gateway', 'indexer', 'oracle', 'reconciliation', 'treasury', 'relayer'];
const EXPOSURE_AMOUNTS = [
  'usdcExposureBaseUnits',
  'balanceBaseUnits',
  'liabilitiesBaseUnits',
  'unexplainedExposureBaseUnits',
];
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function addressesMatch(first, second, label) {
  for (const value of [first, second]) {
    assert.match(value, ADDRESS, `${label} is not an EVM address`);
    assert.doesNotMatch(value, /^0x0{40}$/, `${label} cannot be the zero address`);
  }
  assert.equal(
    first.toLowerCase(),
    second.toLowerCase(),
    `${label} differs from resolved evidence`,
  );
}

function unique(values, name) {
  assert.equal(new Set(values).size, values.length, `${name} duplicates an identity`);
}

function sameSet(actual, expected, name) {
  unique(actual, name);
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    `${name} has missing or unexpected identities`,
  );
}

function baseUnits(value) {
  assert.match(value, /^(0|[1-9][0-9]*)$/, 'Exposure must use unsigned base units');
  return BigInt(value);
}

function credentialFreeEndpoint(value) {
  assert.equal(typeof value, 'string', 'Cohort endpoint must be a URL string');
  const url = new URL(value);
  assert.ok(
    url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search,
    'Cohort endpoints require credential-free HTTPS URLs',
  );
  return url.origin;
}

export function validateCohortConfiguration(config, manifest) {
  const version2 = config?.schemaVersion === 'cotsel.isolated-contract-cohort.v2';
  exactKeys(
    config,
    [
      'schemaVersion',
      'candidateId',
      'chainId',
      'contractAddress',
      'namespace',
      'intakeEnabled',
      'retired',
      'databases',
      'endpoints',
      'signers',
      ...(version2 ? ['runtimeConfigurationSha256', 'tokenAddress'] : []),
    ],
    'Isolated cohort configuration',
  );
  assert.ok(
    ['cotsel.isolated-contract-cohort.v1', 'cotsel.isolated-contract-cohort.v2'].includes(
      config.schemaVersion,
    ),
    'Unsupported cohort configuration version',
  );
  if (version2)
    assert.match(
      config.runtimeConfigurationSha256,
      /^[0-9a-f]{64}$/,
      'Incident runtime configuration digest is required',
    );
  if (version2) addressesMatch(config.tokenAddress, config.tokenAddress, 'Cohort USDC token');
  assert.equal(config.candidateId, manifest.candidateId);
  assert.equal(config.chainId, manifest.chain.chainId);
  addressesMatch(config.contractAddress, manifest.contract.address, 'Configured contract address');
  assert.match(config.namespace, /^[a-z][a-z0-9-]{2,62}$/);
  assert.equal(
    config.intakeEnabled,
    false,
    'Intake must be disabled in the reviewed cohort snapshot',
  );
  assert.equal(typeof config.retired, 'boolean', 'Cohort retirement must be explicit');
  exactKeys(
    config.databases,
    manifest.migrations.map((entry) => entry.component),
    'Cohort databases',
  );
  Object.values(config.databases).forEach((name) => assert.match(name, /^[a-z][a-z0-9_]{2,62}$/));
  if (version2)
    assert.match(
      config.databases.relayer,
      /^[a-z][a-z0-9_]*_relayer$/,
      'Cohort relayer database must use the dedicated runtime naming contract',
    );
  exactKeys(config.endpoints, ENDPOINTS, 'Cohort endpoints');
  Object.values(config.endpoints).forEach(credentialFreeEndpoint);
  exactKeys(config.signers, ['oracle', 'relayer'], 'Cohort signers');
  Object.values(config.signers).forEach((value) => addressesMatch(value, value, 'Cohort signer'));
}

async function validateArtifactArchives(proofs, artifacts, load) {
  assert.ok(Array.isArray(proofs), 'Archived artifact proofs are required');
  sameSet(
    proofs.map((proof) => proof.name),
    artifacts.map((artifact) => artifact.name),
    'Archived artifacts',
  );
  for (const artifact of artifacts) {
    const proof = proofs.find((entry) => entry.name === artifact.name);
    exactKeys(
      proof,
      artifact.sbom.required ? ['name', 'provenance', 'sbom'] : ['name', 'provenance'],
      'Archived artifact',
    );
    const fields = artifact.sbom.required ? ['provenance', 'sbom'] : ['provenance'];
    for (const field of fields) {
      assert.equal(
        proof[field].object.sha256,
        artifact[field].sha256,
        `Archived ${artifact.name} ${field} digest differs`,
      );
      await load(proof[field]);
    }
  }
}

async function validateArchivedIndex(proofs, index, load) {
  assert.ok(Array.isArray(proofs), 'Archived index evidence is required');
  const key = (uri, hash) => JSON.stringify([uri, hash]);
  sameSet(
    proofs.map((proof) => key(proof.uri, proof.archive.object.sha256)),
    index.entries.map((entry) => key(entry.artifact.uri, entry.artifact.sha256)),
    'Archived index evidence',
  );
  for (const proof of proofs) {
    exactKeys(proof, ['uri', 'archive'], 'Archived index entry');
    await load(proof.archive);
  }
}

async function validateContractArchives(proofs, contract, load) {
  exactKeys(proofs, ['abi', 'deployedBytecode', ...(contract.recoveryModule ? ['recoveryModule'] : [])], 'Archived contract identity');
  assert.equal(proofs.abi.object.sha256, contract.abiSha256, 'Archived ABI digest differs');
  assert.equal(
    proofs.deployedBytecode.object.sha256,
    contract.deployedBytecodeSha256,
    'Archived deployed bytecode digest differs',
  );
  const abi = JSON.parse((await load(proofs.abi)).toString('utf8'));
  assert.ok(Array.isArray(abi) && abi.length > 0, 'Archived ABI must be a nonempty JSON array');
  assert.equal(Boolean(contract.recoveryModule), abi.some(entry => entry.type === 'function' && entry.name === 'recoveryRegistry'), 'Archived recovery module identity is missing or unexpected');
  if (contract.recoveryModule) await validateRecoveryModuleArchives(contract.recoveryModule, proofs.recoveryModule, load);
  const bytecode = (await load(proofs.deployedBytecode)).toString('utf8');
  assert.match(
    bytecode,
    /^0x(?:[a-f0-9]{2})+$/,
    'Archived deployed bytecode must be nonempty hexadecimal',
  );
}

function validateExposure(exposure, manifest, configuration, contract, now) {
  exactKeys(
    exposure,
    [
      'schemaVersion',
      'candidateIdentitySha256',
      'chainId',
      'contractAddress',
      'asOfBlock',
      'asOfBlockHash',
      'observedAt',
      'activeTradeCount',
      'pendingUnknownTransactions',
      ...EXPOSURE_AMOUNTS,
    ],
    'Cohort exposure',
  );
  assert.equal(exposure.schemaVersion, 'cotsel.cohort-exposure.v1');
  assert.equal(exposure.candidateIdentitySha256, candidateIdentityDigest(manifest));
  assert.equal(exposure.chainId, manifest.chain.chainId);
  addressesMatch(exposure.contractAddress, manifest.contract.address, 'Exposure contract address');
  assert.match(exposure.asOfBlockHash, TX_HASH_PATTERN, 'Exposure must name the exact block hash');
  assert.doesNotMatch(exposure.asOfBlockHash, /^0x0{64}$/);
  assert.ok(
    Number.isSafeInteger(exposure.pendingUnknownTransactions) &&
      exposure.pendingUnknownTransactions >= 0,
  );
  assert.ok(
    Number.isSafeInteger(exposure.asOfBlock) &&
      exposure.asOfBlock >= manifest.contract.deploymentBlock,
  );
  assert.ok(Number.isSafeInteger(exposure.activeTradeCount) && exposure.activeTradeCount >= 0);
  const observedAt = utcTimestamp(exposure.observedAt, 'Exposure observation time');
  assert.ok(
    observedAt >= Date.parse(manifest.createdAt) && observedAt <= now.getTime(),
    'Exposure observation is outside candidate history',
  );
  EXPOSURE_AMOUNTS.forEach((field) => baseUnits(exposure[field]));
  const balances = baseUnits(exposure.balanceBaseUnits) - baseUnits(exposure.liabilitiesBaseUnits);
  assert.ok(
    baseUnits(exposure.unexplainedExposureBaseUnits) >= (balances < 0n ? -balances : balances),
    'Unexplained exposure omits the difference between balance and liabilities',
  );
  addressesMatch(contract.address, manifest.contract.address, 'Record contract address');
  for (const [field, expected] of Object.entries({
    chainId: manifest.chain.chainId,
    deploymentBlock: manifest.contract.deploymentBlock,
    abiSha256: manifest.contract.abiSha256,
    bytecodeSha256: manifest.contract.deployedBytecodeSha256,
    applicationDigest: manifest.artifacts.find((entry) => entry.name === 'gateway').digest,
    indexerDigest: manifest.artifacts.find((entry) => entry.name === 'indexer-pipeline').digest,
    activeTradeCount: exposure.activeTradeCount,
    usdcExposureBaseUnits: exposure.usdcExposureBaseUnits,
    exposureAsOfBlock: exposure.asOfBlock,
  })) {
    assert.equal(contract[field], expected, `Record ${field} differs from resolved evidence`);
  }
  if (configuration.retired) {
    assert.equal(exposure.activeTradeCount, 0, 'A cohort with active trades cannot retire');
    for (const field of EXPOSURE_AMOUNTS)
      assert.equal(exposure[field], '0', 'A cohort with exposure cannot retire');
    assert.equal(exposure.pendingUnknownTransactions, 0, 'Unknown transactions prevent retirement');
  }
  return observedAt;
}

export async function resolveCohort(cohort, contract, options) {
  exactKeys(
    cohort,
    [
      'candidateId',
      'manifest',
      'evidenceIndex',
      'runtimeConfiguration',
      'configuration',
      'exposure',
      'environmentReport',
      'evidenceArtifacts',
      'artifactEvidence',
      'contractEvidence',
      'sourceFiles',
    ],
    'Cohort',
  );
  assert.match(cohort.candidateId, CANDIDATE_ID_PATTERN, 'Cohort candidate ID is invalid');
  const load = (proof) =>
    resolveArchiveObject(proof, { ...options, candidateId: cohort.candidateId });
  const json = async (proof) => JSON.parse((await load(proof)).toString('utf8'));
  const manifest = await json(cohort.manifest);
  assert.equal(manifest.candidateId, cohort.candidateId);
  assert.equal(
    manifest.schemaVersion,
    'cotsel.candidate-manifest.v2',
    'Rollback requires complete version 2 inventory',
  );
  const sourceContext = readCandidateSource(manifest.source.commit);
  const index = await json(cohort.evidenceIndex);
  validateEvidenceIndex(index, manifest, { sourceContext, now: options.now });
  assertEvidenceIndexComplete(index, ['REPORT-02', 'PROG-01']);
  const candidateTime = utcTimestamp(manifest.createdAt, 'Candidate creation time');
  assert.ok(candidateTime <= options.now.getTime(), 'Candidate creation time is in the future');
  assert.ok(
    utcTimestamp(index.generatedAt, 'Evidence index creation time') <= options.now.getTime(),
    'Evidence index is in the future',
  );
  for (const item of [
    ...(manifest.approvals ?? []),
    ...index.entries.map((entry) => ({ decidedAt: entry.reviewer.reviewedAt })),
  ]) {
    const decisionTime = utcTimestamp(item.decidedAt, 'Candidate or evidence approval time');
    assert.ok(
      decisionTime >= candidateTime && decisionTime <= options.now.getTime(),
      'Candidate or evidence approval is outside candidate history',
    );
  }
  assert.equal(
    manifest.contract.verificationStatus,
    'verified',
    'Cohort contract must have a verified deployment record',
  );
  assert.ok(Array.isArray(cohort.sourceFiles), 'Archived source files are required');
  sameSet(
    cohort.sourceFiles.map((entry) => entry.path),
    sourceContext.paths,
    'Archived source',
  );
  for (const entry of cohort.sourceFiles) {
    exactKeys(entry, ['path', 'archive'], 'Archived source entry');
    assert.deepEqual(
      await load(entry.archive),
      candidateSourceFile(sourceContext, entry.path),
      `Archived source differs from exact Git commit: ${entry.path}`,
    );
  }
  await validateArchivedIndex(cohort.evidenceArtifacts, index, load);
  await validateArtifactArchives(cohort.artifactEvidence, manifest.artifacts, load);
  await validateContractArchives(cohort.contractEvidence, manifest.contract, load);
  assert.equal(
    cohort.environmentReport.object.sha256,
    index.environmentReport.sha256,
    'Environment report digest differs',
  );
  await load(cohort.environmentReport);
  assert.equal(
    cohort.runtimeConfiguration.object.sha256,
    manifest.configDigest.sha256,
    'Candidate runtime configuration digest differs',
  );
  assertRedactedRuntimeConfiguration((await load(cohort.runtimeConfiguration)).toString('utf8'));
  const configuration = await json(cohort.configuration);
  validateCohortConfiguration(configuration, manifest);
  const exposure = await json(cohort.exposure);
  const observedAt = validateExposure(exposure, manifest, configuration, contract, options.now);
  return { manifest, configuration, exposure, observedAt };
}

export function validatePair(record, current, rollback) {
  const pair = [current, rollback];
  assert.equal(record.releaseManifest.candidateId, current.manifest.candidateId);
  assert.equal(record.releaseManifest.sha256, record.cohorts.current.manifest.object.sha256);
  assert.equal(current.manifest.rollbackTarget.kind, 'candidate');
  assert.equal(
    current.manifest.rollbackTarget.candidateId,
    rollback.manifest.candidateId,
    'Rollback target differs from the resolved candidate',
  );
  assert.equal(
    rollback.manifest.status,
    'promoted',
    'Rollback target must have a previously accepted promotion record',
  );
  assert.ok(
    Date.parse(rollback.manifest.createdAt) <= Date.parse(current.manifest.createdAt),
    'Rollback target is newer than the current candidate',
  );
  for (const value of pair) {
    assert.equal(value.manifest.environment.name, record.environment);
    assert.equal(
      value.configuration.chainId,
      84532,
      'Rollback pair requires Base Sepolia chain 84532',
    );
  }
  assert.equal(
    current.manifest.environment.classification,
    rollback.manifest.environment.classification,
    'Cohort environment classifications differ',
  );
  assert.notEqual(
    current.configuration.namespace,
    rollback.configuration.namespace,
    'Cohort namespaces must be isolated',
  );
  unique(
    pair.flatMap((value) => Object.values(value.configuration.databases)),
    'Cohort databases',
  );
  unique(
    pair.flatMap((value) =>
      Object.values(value.configuration.endpoints).map(credentialFreeEndpoint),
    ),
    'Cohort HTTPS origins',
  );
  unique(
    pair.flatMap((value) =>
      Object.values(value.configuration.signers).map((address) => address.toLowerCase()),
    ),
    'Cohort EOA signers',
  );
  assert.equal(
    current.exposure.asOfBlock,
    rollback.exposure.asOfBlock,
    'Exposure must use one finalized block for both addresses',
  );
  assert.equal(
    current.exposure.asOfBlockHash,
    rollback.exposure.asOfBlockHash,
    'Exposure block hashes differ',
  );
  const unknown =
    current.exposure.pendingUnknownTransactions + rollback.exposure.pendingUnknownTransactions;
  assert.ok(
    Number.isSafeInteger(unknown),
    'Combined unknown transaction count is outside the supported range',
  );
  assert.equal(
    record.reconciliation.pendingUnknownTransactions,
    unknown,
    'Combined unknown transactions differ from archived exposure',
  );
  const unexplained = pair.reduce(
    (total, value) => total + baseUnits(value.exposure.unexplainedExposureBaseUnits),
    0n,
  );
  assert.equal(
    record.reconciliation.unexplainedExposureBaseUnits,
    String(unexplained),
    'Combined unexplained exposure differs from archived exposure',
  );
}
