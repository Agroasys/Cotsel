import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  requireRecoveryRegistry,
  validateBaseSepoliaSelection,
} from '../validate-base-sepolia-staging-contract.mjs';

const manifest = JSON.parse(readFileSync('integration/base-sepolia-staging-contract.json', 'utf8'));
const deployment = JSON.parse(
  readFileSync('contracts/reports/deploy/base-sepolia/agroasysescrow-deploy.json', 'utf8'),
);

function requested(overrides = {}) {
  return {
    address: manifest.address,
    deploymentBlock: String(manifest.deploymentBlock),
    usdcAddress: manifest.usdcAddress,
    ...overrides,
  };
}

test('accepts only the independently accepted deployment evidence', () => {
  const result = validateBaseSepoliaSelection({ manifest, deployment, requested: requested() });
  assert.deepEqual(result, {
    address: manifest.address,
    deploymentBlock: manifest.deploymentBlock,
    chainId: 84532,
  });
});

test('rejects a recovery registry on the legacy staging manifest', () => {
  const successor = { ...manifest, recoveryRegistry: '0x00000000000000000000000000000000000000c3' };
  assert.throws(
    () => validateBaseSepoliaSelection({ manifest: successor, deployment, requested: requested() }),
    /reviewed recovery registry intents/,
  );
});

test('rejects a historical runtime address or start block', () => {
  assert.throws(
    () =>
      validateBaseSepoliaSelection({
        manifest,
        deployment,
        requested: requested({
          address: '0xB594Cd561F28daBD771f9b358CF2bc731d14EDBd',
          deploymentBlock: '45807259',
        }),
      }),
    /requested address does not match/,
  );
});

test('rejects a wrong start block or USDC independently', () => {
  assert.throws(
    () =>
      validateBaseSepoliaSelection({
        manifest,
        deployment,
        requested: requested({ deploymentBlock: '45807259' }),
      }),
    /requested deployment block does not match/,
  );
  assert.throws(
    () =>
      validateBaseSepoliaSelection({
        manifest,
        deployment,
        requested: requested({ usdcAddress: '0x0000000000000000000000000000000000000001' }),
      }),
    /requested USDC does not match/,
  );
});

test('rejects withdrawn acceptance or deployment evidence drift', () => {
  const unaccepted = structuredClone(manifest);
  unaccepted.acceptance.decision = 'PENDING';
  assert.throws(
    () =>
      validateBaseSepoliaSelection({ manifest: unaccepted, deployment, requested: requested() }),
    /acceptance decision does not match/,
  );

  const driftedDeployment = structuredClone(deployment);
  driftedDeployment.contract.deploymentReceiptStatus = 0;
  assert.throws(
    () =>
      validateBaseSepoliaSelection({
        manifest,
        deployment: driftedDeployment,
        requested: requested(),
      }),
    /deployment receipt status does not match/,
  );
});

test('rejects an acceptance record that does not identify the independent decision', () => {
  const wrongDecision = structuredClone(manifest);
  wrongDecision.acceptance.evidence = 'https://github.com/Agroasys/Cotsel/issues/639';
  assert.throws(
    () =>
      validateBaseSepoliaSelection({
        manifest: wrongDecision,
        deployment,
        requested: requested(),
      }),
    /acceptance evidence does not match/,
  );
});

test('rejects compiler, bytecode, and role drift', () => {
  for (const mutate of [
    (candidate) => {
      candidate.artifact.compilerSettings.optimizer.runs = 200;
    },
    (candidate) => {
      candidate.artifact.normalizedRuntimeBytecodeSha256 = '0'.repeat(64);
    },
    (candidate) => {
      candidate.contract.constructorArguments.oracleAddress =
        '0x0000000000000000000000000000000000000001';
    },
  ]) {
    const driftedDeployment = structuredClone(deployment);
    mutate(driftedDeployment);
    assert.throws(() =>
      validateBaseSepoliaSelection({
        manifest,
        deployment: driftedDeployment,
        requested: requested(),
      }),
    );
  }
});

test('requires the recovery registry of the accepted cohort', () => {
  const demo = JSON.parse(readFileSync('integration/base-sepolia-demo-contract.json', 'utf8'));
  const registry = '0x00000000000000000000000000000000000000c3';
  for (const accepted of [manifest, demo]) {
    assert.equal(requireRecoveryRegistry(accepted, 'none'), 'none');
    assert.throws(
      () => requireRecoveryRegistry(accepted, registry),
      /requested recovery registry does not match/,
    );
    assert.throws(() => requireRecoveryRegistry(accepted, undefined), /--recovery-registry/);
  }
  const successor = { ...manifest, recoveryRegistry: registry };
  assert.equal(
    requireRecoveryRegistry(successor, registry.toUpperCase().replace('0X', '0x')),
    registry,
  );
  assert.throws(
    () => requireRecoveryRegistry(successor, 'none'),
    /requested recovery registry does not match/,
  );
});

function successorEvidence() {
  const registry = '0x00000000000000000000000000000000000000c3';
  const successor = structuredClone(manifest);
  const report = structuredClone(deployment);
  const policy = {
    maxEvidenceAge: 900,
    maxCertificateLifetime: 600,
    verificationPolicyDigest: `0x${'b'.repeat(64)}`,
  };
  Object.assign(successor, {
    schemaVersion: 'cotsel.base-sepolia-staging-contract.v2',
    recoveryRegistry: registry,
    recoveryModule: { abiSha256: 'c'.repeat(64), deployedBytecodeSha256: 'd'.repeat(64), policy },
    runtimeCodehash: `0x${'e'.repeat(64)}`,
    indexerAbiFingerprint: 'f'.repeat(64),
    acceptance: {
      ...manifest.acceptance,
      acceptedAt: '2026-12-13T11:00:00Z',
      evidence: 'https://github.com/Agroasys/Cotsel/issues/639#issuecomment-9999999999',
    },
  });
  report.generatedAt = '2026-12-13T10:00:00Z';
  report.artifact.runtimeCodehash = successor.runtimeCodehash;
  report.artifact.indexerAbiFingerprint = successor.indexerAbiFingerprint;
  report.contract.constructorArguments.recoveryPolicy = { ...policy };
  report.contract.recoveryModule = {
    address: registry,
    escrowAddress: successor.address,
    abiSha256: successor.recoveryModule.abiSha256,
    deployedBytecodeSha256: successor.recoveryModule.deployedBytecodeSha256,
    verification: { requested: true, status: 'already-verified' },
    ...policy,
  };
  const deploymentEvidenceSha256 = createHash('sha256')
    .update(JSON.stringify(report))
    .digest('hex');
  successor.deploymentEvidenceSha256 = deploymentEvidenceSha256;
  return {
    manifest: successor,
    deployment: report,
    deploymentEvidenceSha256,
    requested: requested({
      gatewayImageTag: successor.sourceCommit,
      recoveryRegistry: registry,
      runtimeCodehash: successor.runtimeCodehash,
      indexerAbiFingerprint: successor.indexerAbiFingerprint,
    }),
  };
}

test('accepts an independently reviewed successor with its exact verified report and paired image', () => {
  const candidate = successorEvidence();
  assert.equal(validateBaseSepoliaSelection(candidate).address, candidate.manifest.address);
});

test('refuses successor selection with a stale or incomplete approval or report', () => {
  for (const [alter, message] of [
    [
      (candidate) => {
        candidate.manifest.acceptance.decision = 'PENDING';
      },
      /acceptance decision/,
    ],
    [
      (candidate) => {
        candidate.manifest.acceptance.evidence = manifest.acceptance.evidence;
      },
      /successor acceptance evidence/,
    ],
    [
      (candidate) => {
        candidate.manifest.acceptance.acceptedAt = '2026-12-13T09:00:00Z';
      },
      /successor approval date/,
    ],
    [
      (candidate) => {
        candidate.deploymentEvidenceSha256 = '0'.repeat(64);
      },
      /deployment evidence digest/,
    ],
    [
      (candidate) => {
        delete candidate.deployment.contract.recoveryModule;
      },
      /verified recovery registry/,
    ],
    [
      (candidate) => {
        candidate.deployment.contract.recoveryModule.verification.status = 'skipped';
      },
      /recovery registry verification/,
    ],
    [
      (candidate) => {
        candidate.deployment.contract.recoveryModule.maxEvidenceAge += 1;
      },
      /recovery policy/,
    ],
    [
      (candidate) => {
        candidate.deployment.contract.recoveryModule.escrowAddress =
          candidate.manifest.recoveryRegistry;
      },
      /recovery registry escrow/,
    ],
  ]) {
    const candidate = successorEvidence();
    alter(candidate);
    assert.throws(() => validateBaseSepoliaSelection(candidate), message);
  }
});

test('refuses a successor registry with mismatched staging runtime inputs', () => {
  const candidate = successorEvidence();
  for (const [field, value, message] of [
    ['gatewayImageTag', '0'.repeat(40), /requested Gateway image/],
    ['recoveryRegistry', 'none', /requested recovery registry/],
    ['runtimeCodehash', `0x${'1'.repeat(64)}`, /requested runtime codehash/],
    ['indexerAbiFingerprint', '2'.repeat(64), /requested indexer ABI fingerprint/],
  ]) {
    assert.throws(
      () =>
        validateBaseSepoliaSelection({
          ...candidate,
          requested: { ...candidate.requested, [field]: value },
        }),
      message,
    );
  }
});

test('the staging plan requires the successor report and pins the deployment evidence bytes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'base-sepolia-successor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reportPath = 'contracts/reports/deploy/base-sepolia/successor-deployment.json';
  mkdirSync(join(root, 'integration'));
  mkdirSync(join(root, 'contracts/reports/deploy/base-sepolia'), { recursive: true });
  symlinkSync(resolve('scripts'), join(root, 'scripts'));
  const candidate = successorEvidence();
  candidate.manifest.deploymentEvidence = reportPath;
  const report = JSON.stringify(candidate.deployment);
  candidate.manifest.deploymentEvidenceSha256 = createHash('sha256').update(report).digest('hex');
  writeFileSync(
    join(root, 'integration/base-sepolia-staging-successor-contract.json'),
    JSON.stringify(candidate.manifest),
  );
  const env = {
    ...process.env,
    DEMO_MODE: 'false',
    GATEWAY_IMAGE_TAG: candidate.requested.gatewayImageTag,
    BASE_SEPOLIA_ESCROW_ADDRESS: candidate.requested.address,
    BASE_SEPOLIA_CONTRACT_START_BLOCK: candidate.requested.deploymentBlock,
    BASE_SEPOLIA_USDC_ADDRESS: candidate.requested.usdcAddress,
    BASE_SEPOLIA_RECOVERY_REGISTRY: candidate.requested.recoveryRegistry,
    BASE_SEPOLIA_ESCROW_CODEHASH: candidate.requested.runtimeCodehash,
    ESCROW_ABI_FINGERPRINT: candidate.requested.indexerAbiFingerprint,
  };
  const planSelection = () =>
    spawnSync('bash', ['scripts/validate-base-sepolia-selection.sh'], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
  const missingReport = planSelection();
  assert.equal(missingReport.status, 1);
  assert.match(missingReport.stderr, /verified deployment report/);

  writeFileSync(join(root, reportPath), report);
  const accepted = planSelection();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /accepted Base Sepolia selection verified/);

  writeFileSync(join(root, reportPath), report + '\n');
  const changed = planSelection();
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /deployment evidence digest/);
});
