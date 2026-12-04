import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readCandidateSource } from '../lib/release-candidate-source.mjs';
import { validateCandidateManifest } from '../lib/release-candidate-manifest.mjs';
import {
  archiveCacheFilename,
  cachedArchiveReader,
  sha256Bytes,
} from '../lib/cohort-archive-object.mjs';
import {
  rollbackDecisionDigest,
  validateRollbackApprovals,
} from '../lib/contract-cohort-approvals.mjs';
import { resolveContractCohortRollbackRecord } from '../lib/contract-cohort-resolution.mjs';
import { cohortRollbackFixture, NOW, REDACTED_RUNTIME } from './helpers/cohortRollbackFixture.mjs';

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const resolve = (fixture, now = NOW) =>
  resolveContractCohortRollbackRecord(fixture.record, { readObject: fixture.readObject, now });

test('the release profile appoints a separate Protocol approver without changing business authority', async () => {
  const registry = JSON.parse(
    await readFile(
      new URL('../../integration/release-authority-profile.json', import.meta.url),
      'utf8',
    ),
  );
  const profile = registry.profiles.find(
    (entry) => entry.profileId === 'agroasys-internal-base-sepolia-v1',
  );
  assert.equal(profile.promotionPolicy, 'named-two-person');
  assert.deepEqual(profile.rollbackApprovalRoles, {
    Protocol: 'czpyioe',
    Finance: 'astton',
    Operations: 'astton',
    Release: 'astton',
  });
});

test('historical validation uses exact Git source and refuses forged source contexts', async () => {
  const sourceContext = readCandidateSource(commit);
  const manifest = JSON.parse(
    await readFile(
      new URL('./fixtures/release-evidence/candidate-manifest.json', import.meta.url),
      'utf8',
    ),
  );
  manifest.source.commit = commit;
  for (const artifact of manifest.artifacts) {
    if (artifact.sourceRepository === 'Agroasys/Cotsel') artifact.sourceCommit = commit;
  }
  assert.doesNotThrow(() => validateCandidateManifest(manifest, { sourceContext }));
  assert.throws(
    () => validateCandidateManifest(manifest, { sourceContext: { ...sourceContext } }),
    /verified source/,
  );
  const blob = execFileSync('git', ['rev-parse', 'HEAD:integration/release-manifest.json'], {
    encoding: 'utf8',
  }).trim();
  assert.throws(() => readCandidateSource(blob), /must be a Git commit/);
});

test('resolves two isolated cohorts while leaving intake stopped and runtime acceptance open', async () => {
  const result = await resolve(cohortRollbackFixture());
  assert.equal(result.validationScope, 'offline-evidence-consistency');
  assert.equal(result.runtimeAcceptance, false);
  assert.equal(result.archiveCustodyVerified, false);
  assert.equal(result.proposedIntakeCandidateId, null);
  assert.notEqual(result.cohorts.current.contractAddress, result.cohorts.rollback.contractAddress);
});

test('retains v1 configuration history while v2 binds the incident runtime profile and token', async () => {
  const legacy = cohortRollbackFixture((kind, _side, value) => {
    if (kind !== 'configuration') return;
    value.schemaVersion = 'cotsel.isolated-contract-cohort.v1';
    delete value.runtimeConfigurationSha256;
    delete value.tokenAddress;
  });
  assert.equal((await resolve(legacy)).runtimeAcceptance, false);
  for (const field of ['runtimeConfigurationSha256', 'tokenAddress']) {
    const missing = cohortRollbackFixture((kind, side, value) => {
      if (kind === 'configuration' && side === 'current') delete value[field];
    });
    await assert.rejects(resolve(missing), /missing or unexpected/);
  }
});

test('retains the original runtime digest independently of incident configuration', async () => {
  const original = cohortRollbackFixture();
  const changed = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'configuration' && side === 'rollback') value.namespace = 'fixture-new-rollback';
  });
  const before = original.record.cohorts.rollback;
  const after = changed.record.cohorts.rollback;
  const manifest = JSON.parse((await original.readObject(before.manifest.object)).toString('utf8'));
  assert.equal(manifest.configDigest.sha256, sha256Bytes(REDACTED_RUNTIME));
  assert.equal(before.manifest.object.sha256, after.manifest.object.sha256);
  assert.notEqual(before.configuration.object.sha256, after.configuration.object.sha256);
  assert.equal(before.runtimeConfiguration.object.sha256, manifest.configDigest.sha256);
  await resolve(original);
  await resolve(changed);

  const mismatch = cohortRollbackFixture();
  const cohort = mismatch.record.cohorts.rollback;
  cohort.runtimeConfiguration = mismatch.archive(
    cohort.candidateId,
    'wrong-runtime',
    Buffer.from('wrong\n'),
  );
  await assert.rejects(resolve(mismatch), /Candidate runtime configuration digest differs/);

  const unbound = cohortRollbackFixture();
  const target = unbound.record.cohorts.rollback;
  const snapshot = JSON.parse(
    (await unbound.readObject(target.configuration.object)).toString('utf8'),
  );
  snapshot.namespace = 'changed-after-containment';
  target.configuration = unbound.archive(target.candidateId, 'changed-configuration', snapshot);
  await assert.rejects(resolve(unbound), /Containment evidence differs/);
});

test('rejects absent versions, replacement bytes and expired receipts', async () => {
  const missing = cohortRollbackFixture();
  missing.record.cohorts.rollback.manifest.object.versionId = 'not-in-archive';
  await assert.rejects(resolve(missing), /Archive version is unavailable/);

  const tampered = cohortRollbackFixture();
  const ref = tampered.record.cohorts.current.manifest.object;
  tampered.objects.get(`${ref.uri}#${ref.versionId}`).bytes = Buffer.from('{}');
  await assert.rejects(resolve(tampered), /Archived bytes do not match/);

  await assert.rejects(
    resolve(cohortRollbackFixture(), '2099-01-02T00:00:00.000Z'),
    /retention expired/,
  );
});

test('rejects a missing, duplicate or unexpected source file, artifact or migration', async () => {
  const absentSource = cohortRollbackFixture();
  absentSource.record.cohorts.rollback.sourceFiles.pop();
  await assert.rejects(resolve(absentSource), /Archived source has missing/);

  const absentArtifact = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'manifest' && side === 'rollback') value.artifacts.pop();
  });
  await assert.rejects(resolve(absentArtifact), /required artifact .* is missing/);

  const duplicateMigration = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'manifest' && side === 'current') value.migrations.push(value.migrations[0]);
  });
  await assert.rejects(resolve(duplicateMigration), /duplicate migration/);

  const absentSbom = cohortRollbackFixture();
  delete absentSbom.record.cohorts.current.artifactEvidence[0].sbom;
  await assert.rejects(resolve(absentSbom), /Archived artifact has missing/);

  const wrongBytecode = cohortRollbackFixture();
  wrongBytecode.record.cohorts.rollback.contractEvidence.deployedBytecode =
    wrongBytecode.record.cohorts.rollback.contractEvidence.abi;
  await assert.rejects(resolve(wrongBytecode), /Archived deployed bytecode digest differs/);
});

test('requires compatible configurations with isolated domains regardless of string spelling', async () => {
  const collisions = [
    [
      'namespace',
      (configuration) => {
        configuration.namespace = 'fixture-current';
      },
      /namespaces must be isolated/,
    ],
    [
      'database',
      (configuration) => {
        configuration.databases.gateway = 'current_gateway';
      },
      /Cohort databases duplicates/,
    ],
    [
      'HTTPS origin',
      (configuration) => {
        configuration.endpoints.gateway = 'https://CURRENT-gateway.example.test:443/another';
      },
      /Cohort HTTPS origins duplicates/,
    ],
    [
      'signer',
      (configuration) => {
        configuration.signers.oracle = `0x${'3'.repeat(40)}`;
      },
      /Cohort EOA signers duplicates/,
    ],
  ];
  for (const [label, change, expected] of collisions) {
    const fixture = cohortRollbackFixture((kind, side, value) => {
      if (kind === 'configuration' && side === 'rollback') change(value);
    });
    await assert.rejects(resolve(fixture), expected, label);
  }
  const openIntake = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'configuration' && side === 'rollback') value.intakeEnabled = true;
  });
  await assert.rejects(resolve(openIntake), /Intake must be disabled/);
});

test('requires comparable exposure snapshots, explicit discrepancies and safe retirement', async () => {
  const mismatchedBlock = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'exposure' && side === 'rollback') value.asOfBlockHash = `0x${'b'.repeat(64)}`;
  });
  await assert.rejects(resolve(mismatchedBlock), /Exposure block hashes differ/);
  const unmatchedValue = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'exposure' && side === 'current') value.liabilitiesBaseUnits = '101';
  });
  await assert.rejects(resolve(unmatchedValue), /Unexplained exposure omits/);
  const oldExposure = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'exposure' && side === 'current') value.observedAt = '2026-12-03T10:00:00.000Z';
  });
  await assert.rejects(resolve(oldExposure), /exposure must be observed after intake stops/i);
  const retired = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'configuration' && side === 'rollback') value.retired = true;
  });
  await assert.rejects(resolve(retired), /active trades cannot retire/);
});

test('requires historical promotion and binds the incident controls to both exact cohorts', async () => {
  const unpromoted = cohortRollbackFixture((kind, side, value) => {
    if (kind === 'manifest' && side === 'rollback') value.status = 'candidate';
  });
  await assert.rejects(resolve(unpromoted), /previously accepted promotion/);
  const changedControls = cohortRollbackFixture((kind, _, value) => {
    if (kind === 'containment') value.controls.logsPreserved = false;
  });
  await assert.rejects(resolve(changedControls), /Containment evidence differs/);
  const unavailableDestination = cohortRollbackFixture();
  unavailableDestination.record.intakeCandidateId =
    unavailableDestination.record.cohorts.rollback.candidateId;
  await assert.rejects(resolve(unavailableDestination), /requires intake to remain stopped/);
});

test('rejects an expired resumption window and an absent Protocol appointment', async () => {
  const fixture = cohortRollbackFixture();
  fixture.record.resumptionRequested = true;
  fixture.record.approvals = fixture.record.approvals.map((approval) => ({
    ...approval,
    identity: approval.identity ?? 'czpyioe',
    decision: 'approved',
    decidedAt: NOW,
    archive: fixture.record.containmentEvidence,
  }));
  await assert.rejects(
    resolve(fixture, fixture.record.compatibility.windowEndsAt),
    /window is not current/,
  );
  const unappointed = structuredClone(fixture.profile);
  delete unappointed.rollbackApprovalRoles.Protocol;
  await assert.rejects(
    validateRollbackApprovals(fixture.record, unappointed, {
      readProof: async () =>
        assert.fail('An absent authority must fail before reading approval evidence'),
      earliest: 0,
      now: new Date(NOW),
    }),
    /Protocol authority has no recorded appointment/,
  );
});

test('binds approval roles, times, evidence producers and exact decision bytes', async () => {
  const { record, profile } = cohortRollbackFixture();
  const appointedProfile = {
    ...profile,
    rollbackApprovalRoles: { ...profile.rollbackApprovalRoles, Protocol: 'czpyioe' },
  };
  record.resumptionRequested = true;
  record.approvals = record.approvals.map((approval) => ({
    ...approval,
    identity: appointedProfile.rollbackApprovalRoles[approval.role],
    decision: 'approved',
    decidedAt: NOW,
    archive: { role: approval.role },
  }));
  const digest = rollbackDecisionDigest(record, appointedProfile);
  const entries = Object.fromEntries(
    record.approvals.map(({ role, identity, decision, decidedAt }) => [
      role,
      {
        schemaVersion: 'cotsel.rollback-approval.v1',
        decisionSha256: digest,
        role,
        identity,
        decision,
        decidedAt,
        producerIdentity: identity === 'astton' ? 'czpyioe' : 'astton',
      },
    ]),
  );
  const context = {
    earliest: Date.parse(NOW),
    now: new Date(NOW),
    readProof: async (archive) => entries[archive.role],
  };
  assert.equal(await validateRollbackApprovals(record, appointedProfile, context), digest);
  const wrongRole = structuredClone(record);
  wrongRole.approvals[1].identity = 'czpyioe';
  await assert.rejects(
    validateRollbackApprovals(wrongRole, appointedProfile, context),
    /Finance identity differs/,
  );
  const stale = structuredClone(record);
  stale.approvals[0].decidedAt = '2026-12-03T11:59:59.000Z';
  await assert.rejects(
    validateRollbackApprovals(stale, appointedProfile, context),
    /approval is stale/,
  );
  const altered = structuredClone(record);
  altered.compatibility.windowEndsAt = '2026-12-05T00:00:00.000Z';
  await assert.rejects(
    validateRollbackApprovals(altered, appointedProfile, context),
    /approval differs from the exact rollback decision/,
  );
  entries.Protocol.producerIdentity = 'czpyioe';
  await assert.rejects(
    validateRollbackApprovals(record, appointedProfile, context),
    /self-reviewed/,
  );
});

test('offline CLI resolves each exact cached object version and rejects legacy shape-only validation', async () => {
  const fixture = cohortRollbackFixture();
  const cache = await mkdtemp(path.join(tmpdir(), 'cotsel-cohort-fixture-'));
  try {
    const recordPath = path.join(cache, 'record.json');
    await writeFile(recordPath, JSON.stringify(fixture.record));
    await Promise.all(
      [...fixture.objects.values()].map(({ reference, bytes }) =>
        writeFile(
          path.join(cache, archiveCacheFilename(reference)),
          JSON.stringify({ reference, base64: bytes.toString('base64') }),
        ),
      ),
    );
    const result = await resolveContractCohortRollbackRecord(fixture.record, {
      readObject: cachedArchiveReader(cache),
      now: NOW,
    });
    assert.equal(result.archiveCustodyVerified, false);
    const args = [
      'scripts/readiness/validate-contract-cohort-rollback-record.mjs',
      recordPath,
      cache,
    ];
    const resultFromCli = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(resultFromCli.status, 0, resultFromCli.stderr);
    assert.equal(JSON.parse(resultFromCli.stdout).runtimeAcceptance, false);
    await writeFile(
      recordPath,
      JSON.stringify({ schemaVersion: 'cotsel.contract-cohort-rollback.v1' }),
    );
    assert.notEqual(spawnSync(process.execPath, args, { encoding: 'utf8' }).status, 0);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});
