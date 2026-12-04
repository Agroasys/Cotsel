import assert from 'node:assert/strict';
import { validateContractCohortRollbackRecord } from '../readiness/validate-contract-cohort-rollback-record.mjs';
import { candidateIdentityDigest } from './release-candidate-manifest.mjs';
import { authorityProfileForManifest } from './release-authority-profile.mjs';
import { IDENTITY_PATTERN } from './release-evidence-validation.mjs';
import { resolveCohort, validatePair } from './contract-cohort-candidate.mjs';
import { exactKeys, resolveArchiveObject, utcTimestamp } from './cohort-archive-object.mjs';
import { validateRollbackApprovals } from './contract-cohort-approvals.mjs';

const CONTRACT_FIELDS = [
  'address',
  'chainId',
  'deploymentBlock',
  'abiSha256',
  'bytecodeSha256',
  'applicationDigest',
  'indexerDigest',
  'activeTradeCount',
  'usdcExposureBaseUnits',
  'exposureAsOfBlock',
];
const CONTROL_FIELDS = [
  'intakeStopped',
  'promotionDisabled',
  'logsPreserved',
  'addressQualifiedIndexing',
  'independentReconciliation',
  'perAddressMonitoring',
];
function validateShape(record) {
  exactKeys(
    record,
    [
      'schemaVersion',
      'recordId',
      'incidentReference',
      'environment',
      'releaseManifest',
      'decision',
      'contracts',
      'controls',
      'compatibility',
      'reconciliation',
      'resumptionRequested',
      'approvals',
      'containmentEvidence',
      'cohorts',
      'intakeCandidateId',
    ],
    'Rollback record',
  );
  assert.equal(record.schemaVersion, 'cotsel.contract-cohort-rollback.v2');
  assert.equal(
    record.environment,
    'base-sepolia-staging',
    'Rollback evidence is scoped to Base Sepolia staging',
  );
  exactKeys(record.releaseManifest, ['candidateId', 'sha256'], 'Current manifest reference');
  exactKeys(record.decision, ['action', 'owner', 'decidedAt', 'rationale'], 'Rollback decision');
  assert.match(
    record.decision.owner,
    IDENTITY_PATTERN,
    'Rollback decision owner must be a canonical identity',
  );
  exactKeys(record.contracts, ['current', 'rollback'], 'Contracts');
  for (const contract of Object.values(record.contracts))
    exactKeys(contract, CONTRACT_FIELDS, 'Contract summary');
  exactKeys(record.controls, CONTROL_FIELDS, 'Rollback controls');
  exactKeys(
    record.compatibility,
    ['windowStartsAt', 'windowEndsAt', 'knownLimits'],
    'Rollback window',
  );
  exactKeys(
    record.reconciliation,
    ['pendingUnknownTransactions', 'unexplainedExposureBaseUnits'],
    'Reconciliation summary',
  );
  exactKeys(record.cohorts, ['current', 'rollback'], 'Cohorts');
  assert.equal(typeof record.resumptionRequested, 'boolean', 'Resumption request must be explicit');
  assert.ok(Array.isArray(record.approvals), 'Approval records are required');
  const historicalContracts = Object.fromEntries(
    Object.entries(record.contracts).map(([role, contract]) => [
      role,
      { ...contract, exposureEvidence: 'resolved separately' },
    ]),
  );
  // Reuse the v1 field rules. Only the resolver can check the v2 archive and authority bindings.
  validateContractCohortRollbackRecord({
    ...record,
    schemaVersion: 'cotsel.contract-cohort-rollback.v1',
    contracts: historicalContracts,
    evidence: ['resolved separately'],
    reconciliation: { ...record.reconciliation, evidence: ['resolved separately'] },
    approvals: record.approvals.map((approval) => ({
      ...approval,
      identity: approval.identity ?? 'appointment pending',
      evidence: 'resolved separately',
    })),
    resumptionAuthorized: record.resumptionRequested,
  });
  record.compatibility.knownLimits.forEach((value) =>
    assert.ok(typeof value === 'string' && value.trim(), 'Compatibility limits must be named'),
  );
}

function validateProposedRoute(record, current, rollback) {
  const target = [current, rollback].find(
    (value) => value.manifest.candidateId === record.intakeCandidateId,
  );
  const action = record.decision.action;
  if (!record.resumptionRequested || action === 'stop_intake' || action === 'forward_fix') {
    assert.equal(record.intakeCandidateId, null, 'This decision requires intake to remain stopped');
    assert.equal(record.resumptionRequested, false, 'This decision cannot request resumption');
    return;
  }
  if (action === 'rollback') {
    assert.equal(target, rollback, 'Rollback can target only the previously promoted cohort');
  }
  if (record.intakeCandidateId !== null) {
    assert.ok(target, 'Proposed intake target is not a resolved cohort');
    assert.equal(target.configuration.retired, false, 'Retired cohorts cannot receive new intake');
  }
}

/** Verifies offline evidence and configuration. The output confers no runtime permission. */
export async function resolveContractCohortRollbackRecord(
  record,
  { readObject, now = new Date() } = {},
) {
  const time = new Date(now);
  assert.ok(Number.isFinite(time.getTime()), 'Validation time is invalid');
  assert.equal(typeof readObject, 'function', 'An archive byte reader is required');
  validateShape(record);
  const decisionAt = utcTimestamp(record.decision.decidedAt, 'Decision time');
  assert.ok(decisionAt <= time.getTime(), 'Decision time is in the future');
  const startsAt = utcTimestamp(record.compatibility.windowStartsAt, 'Compatibility window start');
  const endsAt = utcTimestamp(record.compatibility.windowEndsAt, 'Compatibility window end');
  if (record.resumptionRequested) {
    assert.ok(
      startsAt <= time.getTime() && time.getTime() < endsAt,
      'Compatibility window is not current',
    );
  }
  const options = {
    readObject,
    now: time,
    retainThrough: record.resumptionRequested ? endsAt : undefined,
  };
  const current = await resolveCohort(record.cohorts.current, record.contracts.current, options);
  const rollback = await resolveCohort(record.cohorts.rollback, record.contracts.rollback, options);
  validatePair(record, current, rollback);
  assert.ok(
    rollback.manifest.approvals.every((approval) => Date.parse(approval.decidedAt) <= decisionAt),
    'Rollback promotion was not approved at decision time',
  );
  validateProposedRoute(record, current, rollback);
  const readProof = async (proof) =>
    JSON.parse(
      (
        await resolveArchiveObject(proof, {
          ...options,
          candidateId: current.manifest.candidateId,
        })
      ).toString('utf8'),
    );
  const containment = await readProof(record.containmentEvidence);
  const cohortIdentities = {
    current: candidateIdentityDigest(current.manifest),
    rollback: candidateIdentityDigest(rollback.manifest),
  };
  exactKeys(
    containment,
    [
      'schemaVersion',
      'recordId',
      'incidentReference',
      'cohortIdentities',
      'configurationSha256',
      'controls',
      'observedAt',
    ],
    'Containment evidence',
  );
  assert.deepEqual(
    containment,
    {
      schemaVersion: 'cotsel.cohort-containment.v1',
      recordId: record.recordId,
      incidentReference: record.incidentReference,
      cohortIdentities,
      configurationSha256: {
        current: record.cohorts.current.configuration.object.sha256,
        rollback: record.cohorts.rollback.configuration.object.sha256,
      },
      controls: record.controls,
      observedAt: containment.observedAt,
    },
    'Containment evidence differs from the exact incident and cohorts',
  );
  const containmentAt = utcTimestamp(containment.observedAt, 'Containment observation time');
  assert.ok(containmentAt <= time.getTime(), 'Containment observation is in the future');
  assert.ok(
    containmentAt <= current.observedAt && containmentAt <= rollback.observedAt,
    'Exposure must be observed after intake stops',
  );
  if (record.resumptionRequested) {
    assert.ok(
      current.observedAt >= startsAt && rollback.observedAt >= startsAt,
      'Exposure is stale for the compatibility window',
    );
  }
  const profile = authorityProfileForManifest(current.manifest);
  assert.ok(
    Object.values(profile.approvalRoles).includes(record.decision.owner),
    'Decision owner is outside the current authority profile',
  );
  const decisionSha256 = await validateRollbackApprovals(record, profile, {
    readProof,
    earliest: Math.max(decisionAt, containmentAt, current.observedAt, rollback.observedAt),
    now: time,
  });
  return {
    validationScope: 'offline-evidence-consistency',
    runtimeAcceptance: false,
    archiveCustodyVerified: false,
    decisionSha256,
    proposedIntakeCandidateId: record.intakeCandidateId,
    cohorts: Object.fromEntries(
      Object.entries({ current, rollback }).map(([name, value]) => [
        name,
        {
          candidateId: value.manifest.candidateId,
          identitySha256: cohortIdentities[name],
          chainId: value.configuration.chainId,
          contractAddress: value.configuration.contractAddress,
          namespace: value.configuration.namespace,
        },
      ]),
    ),
  };
}
