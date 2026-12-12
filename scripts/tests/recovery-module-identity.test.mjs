// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  candidateIdentityDigest,
  candidateIdentity,
  validateCandidateManifest,
} from '../lib/release-candidate-manifest.mjs';
import {
  validateRecoveryModuleIdentity,
  validateRecoveryModuleArchives,
} from '../lib/recovery-module-evidence.mjs';
import { sha256Bytes } from '../lib/cohort-archive-object.mjs';
import { cohortRollbackFixture, NOW } from './helpers/cohortRollbackFixture.mjs';
import { resolveContractCohortRollbackRecord } from '../lib/contract-cohort-resolution.mjs';
const manifest = JSON.parse(
  await readFile(new URL('./fixtures/release-evidence/candidate-manifest.json', import.meta.url)),
);
export const moduleIdentity = {
  name: 'EscrowRecoveryRegistry',
  address: '0x' + '8'.repeat(40),
  escrowAddress: manifest.contract.address,
  abiSha256: '1'.repeat(64),
  deployedBytecodeSha256: '2'.repeat(64),
  verificationStatus: 'verified',
  policy: {
    maxEvidenceAge: 3600,
    maxCertificateLifetime: 600,
    verificationPolicyDigest: '0x' + '3'.repeat(64),
  },
};
test('release identity binds every recovery-module field while preserving legacy candidate identity', () => {
  const base = structuredClone(manifest);
  base.contract.recoveryModule = moduleIdentity;
  const original = candidateIdentityDigest(base);
  for (const [field, replacement] of Object.entries({
    address: '0x' + '9'.repeat(40),
    escrowAddress: '0x' + '9'.repeat(40),
    abiSha256: '9'.repeat(64),
    deployedBytecodeSha256: '9'.repeat(64),
    verificationStatus: 'unverified',
    policy: { ...moduleIdentity.policy, maxEvidenceAge: 3601 },
  })) {
    const changed = structuredClone(base);
    changed.contract.recoveryModule[field] = replacement;
    assert.notEqual(candidateIdentityDigest(changed), original, `ignored recovery field ${field}`);
  }
  assert.notEqual(candidateIdentityDigest(manifest), original);
  assert.equal(
    candidateIdentity(base).artifactDigests.length,
    candidateIdentity(manifest).artifactDigests.length + 1,
  );
});
test('records the successor release candidate but refuses to promote it before reviewed intents', () => {
  const candidate = structuredClone(manifest);
  candidate.contract.recoveryModule = moduleIdentity;
  assert.doesNotThrow(() => validateCandidateManifest(candidate));

  const promoted = {
    ...candidate,
    status: 'promoted',
    approvals: [
      { role: 'Release Owner', identity: 'astton', decision: 'approved', decidedAt: NOW },
      { role: 'Security reviewer', identity: 'czpyioe', decision: 'approved', decidedAt: NOW },
      { role: 'Operations reviewer', identity: 'astton', decision: 'approved', decidedAt: NOW },
    ],
  };
  assert.doesNotThrow(() =>
    validateCandidateManifest({ ...promoted, contract: manifest.contract }),
  );
  assert.throws(() => validateCandidateManifest(promoted), /reviewed recovery registry intents/);
});

test('refuses another parent, missing fields, zero identities and invalid policy values', () => {
  assert.doesNotThrow(() =>
    validateRecoveryModuleIdentity(moduleIdentity, manifest.contract.address),
  );
  for (const change of [
    (value) => {
      delete value.policy;
    },
    (value) => {
      value.escrowAddress = value.address;
    },
    (value) => {
      value.address = '0x' + '0'.repeat(40);
    },
    (value) => {
      value.policy.maxCertificateLifetime = 604801;
    },
    (value) => {
      value.policy.verificationPolicyDigest = '0x' + '0'.repeat(64);
    },
  ]) {
    const value = structuredClone(moduleIdentity);
    change(value);
    assert.throws(() => validateRecoveryModuleIdentity(value, manifest.contract.address));
  }
});
test('resolves both module archive objects and rejects missing, changed and unverified evidence', async () => {
  const abi = Buffer.from(JSON.stringify([{ type: 'function', name: 'escrow' }]));
  const code = Buffer.from('0x60006000');
  const module = {
    ...moduleIdentity,
    abiSha256: sha256Bytes(abi),
    deployedBytecodeSha256: sha256Bytes(code),
  };
  const proofs = {
    abi: { object: { sha256: module.abiSha256 } },
    deployedBytecode: { object: { sha256: module.deployedBytecodeSha256 } },
  };
  const seen = [];
  const load = async (proof) => {
    seen.push(proof);
    return proof === proofs.abi ? abi : code;
  };
  await validateRecoveryModuleArchives(module, proofs, load);
  assert.equal(seen.length, 2);
  await assert.rejects(
    validateRecoveryModuleArchives(module, { abi: proofs.abi }, load),
    /missing or unexpected/,
  );
  await assert.rejects(
    validateRecoveryModuleArchives(module, { ...proofs, deployedBytecode: proofs.abi }, load),
    /code archive differs/,
  );
  await assert.rejects(
    validateRecoveryModuleArchives({ ...module, verificationStatus: 'unverified' }, proofs, load),
    /verified deployment/,
  );
  await assert.rejects(
    validateRecoveryModuleArchives(module, proofs, async () => {
      throw new Error('missing archive object');
    }),
    /missing archive/,
  );
});

test('cohort resolution requires the module archives when the escrow exposes its recovery authority', async () => {
  const fixture = () =>
    cohortRollbackFixture((kind, side, value) => {
      if (kind !== 'contractEvidence' || side !== 'current') return;
      value.proofs.abi = value.archive('root-with-recovery-abi', [
        { type: 'function', name: 'recoveryRegistry' },
      ]);
      const abi = value.archive('recovery-abi', [{ type: 'function', name: 'escrow' }]);
      const deployedBytecode = value.archive('recovery-runtime', Buffer.from('0x60006001'));
      value.contract.abiSha256 = value.proofs.abi.object.sha256;
      value.contract.recoveryModule = {
        ...moduleIdentity,
        escrowAddress: value.contract.address,
        abiSha256: abi.object.sha256,
        deployedBytecodeSha256: deployedBytecode.object.sha256,
      };
      value.proofs.recoveryModule = { abi, deployedBytecode };
    });
  const valid = fixture();
  const options = (current) => ({ readObject: current.readObject, now: new Date(NOW) });
  assert.equal(
    (await resolveContractCohortRollbackRecord(valid.record, options(valid))).runtimeAcceptance,
    false,
  );
  const missing = fixture();
  delete missing.record.cohorts.current.contractEvidence.recoveryModule;
  await assert.rejects(
    resolveContractCohortRollbackRecord(missing.record, options(missing)),
    /missing or unexpected/,
  );
  const changed = fixture();
  changed.record.cohorts.current.contractEvidence.recoveryModule.deployedBytecode =
    changed.record.cohorts.current.contractEvidence.recoveryModule.abi;
  await assert.rejects(
    resolveContractCohortRollbackRecord(changed.record, options(changed)),
    /code archive differs/,
  );
});
