import assert from 'node:assert/strict';
import { exactKeys, utcTimestamp } from './cohort-archive-object.mjs';
import { IDENTITY_PATTERN, canonicalDigest } from './release-evidence-validation.mjs';
import {
  requireAuthorizedEvidenceProducer,
  requireRecusedEvidenceReviewer,
} from './release-authority-profile.mjs';

export const ROLLBACK_ROLES = ['Protocol', 'Finance', 'Operations', 'Release'];

export function approvalBindings(profile) {
  return Object.fromEntries(
    ROLLBACK_ROLES.map((role) => [role, profile.rollbackApprovalRoles?.[role] ?? null]),
  );
}

export function rollbackDecisionDigest(record, profile) {
  const decision = { ...record };
  delete decision.approvals;
  return canonicalDigest({
    decision,
    authority: profile.profileId,
    roles: approvalBindings(profile),
  });
}

export async function validateRollbackApprovals(record, profile, { readProof, earliest, now }) {
  assert.deepEqual(
    record.approvals.map((approval) => approval.role).sort(),
    [...ROLLBACK_ROLES].sort(),
    'Exactly four distinct rollback approval roles are required',
  );
  const bindings = approvalBindings(profile);
  const decisionSha256 = rollbackDecisionDigest(record, profile);
  const approvingIdentities = new Set();
  for (const approval of record.approvals) {
    const { role, identity, decision } = approval;
    assert.ok(
      ['pending', 'approved', 'rejected'].includes(decision),
      'Unknown rollback approval decision',
    );
    const pending = decision === 'pending';
    exactKeys(
      approval,
      pending
        ? ['role', 'identity', 'decision']
        : ['role', 'identity', 'decision', 'decidedAt', 'archive'],
      'Rollback approval',
    );
    if (pending) {
      assert.equal(
        identity,
        bindings[role],
        `${role} pending identity differs from the authority profile`,
      );
      continue;
    }
    assert.ok(
      typeof bindings[role] === 'string' && IDENTITY_PATTERN.test(bindings[role]),
      `${role} authority has no recorded appointment`,
    );
    assert.equal(identity, bindings[role], `${role} identity differs from the authority profile`);
    const decidedAt = utcTimestamp(approval.decidedAt, `${role} approval time`);
    assert.ok(
      decidedAt >= earliest && decidedAt <= now.getTime(),
      `${role} approval is stale or in the future`,
    );
    const proof = await readProof(approval.archive);
    exactKeys(
      proof,
      [
        'schemaVersion',
        'decisionSha256',
        'role',
        'identity',
        'decision',
        'decidedAt',
        'producerIdentity',
      ],
      'Archived rollback approval',
    );
    assert.deepEqual(
      proof,
      {
        schemaVersion: 'cotsel.rollback-approval.v1',
        decisionSha256,
        role,
        identity,
        decision,
        decidedAt: approval.decidedAt,
        producerIdentity: proof.producerIdentity,
      },
      'Archived approval differs from the exact rollback decision',
    );
    const fail = (message) => assert.fail(message);
    requireAuthorizedEvidenceProducer(fail, profile, proof.producerIdentity, role);
    assert.notEqual(proof.producerIdentity, identity, 'Approval evidence cannot be self-reviewed');
    requireRecusedEvidenceReviewer(fail, profile, proof.producerIdentity, identity, role);
    if (decision === 'approved') approvingIdentities.add(identity);
  }
  if (record.resumptionRequested) {
    assert.equal(
      profile.promotionPolicy,
      'named-two-person',
      'Current authority blocks resumption',
    );
    assert.ok(
      record.approvals.every((approval) => approval.decision === 'approved'),
      'Every role must approve resumption',
    );
    assert.ok(approvingIdentities.size >= 2, 'Independent resumption review is required');
  }
  return decisionSha256;
}
