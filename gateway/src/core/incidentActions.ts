/** SPDX-License-Identifier: Apache-2.0 */
import { incidentRefMatches, type VerifiedContainment } from './containmentEvidence';
import type { GovernanceActionRecord, GovernanceActionStore } from './governanceStore';

// A freeze decision or an unpause signature is never proof of an upstream correction.
export function incidentAction(row: VerifiedContainment, a: GovernanceActionRecord) {
  const binding = a.audit.unpauseBinding;
  // An episode clearance binds a commitment; its prepared evidence names the current incident.
  const prepared = a.audit.reconciliationEvidence;
  const incidentRefs = [
    binding?.incidentRef,
    prepared?.decision === 'reconciliation_episode_verified' ? prepared.currentIncidentRef : null,
  ].filter((ref) => typeof ref === 'string');
  if (
    row.evidence.status !== 'verified' ||
    a.category !== 'unpause' ||
    row.tradeId !== a.tradeId ||
    binding?.scope !== 'TRADE' ||
    binding.tradeId !== row.tradeId ||
    !incidentRefs.some((ref) => incidentRefMatches(ref, row.incidentReference))
  )
    return null;
  const check = a.audit.reconciliationEvidenceCheck;
  const evidence = check?.evidence as
    { incidentReference?: unknown; clearedRunKey?: unknown } | undefined;
  const matched =
    check?.status === 'verified' &&
    check.decision === 'reconciliation_recovery_verified' &&
    row.clearedRunKey &&
    evidence?.incidentReference === row.incidentReference &&
    evidence.clearedRunKey === row.clearedRunKey;
  return {
    tradeId: row.tradeId,
    incidentReference: row.incidentReference,
    actionId: a.actionId,
    requestId: a.requestId,
    method: a.contractMethod,
    requestedBy: a.audit.requestedBy,
    ticketRef: a.audit.ticketRef,
    createdAt: a.createdAt,
    status: a.status,
    verification: a.verificationState ?? 'not_started',
    transactionHash: a.txHash,
    recheck: matched
      ? 'verified'
      : check?.status === 'failed'
        ? 'failed'
        : check
          ? 'unmatched'
          : 'unavailable',
    checkedAt: typeof check?.checkedAt === 'string' ? check.checkedAt : null,
    clearedRunKey: matched ? row.clearedRunKey : null,
  };
}

export async function incidentActions(row: VerifiedContainment, store?: GovernanceActionStore) {
  if (!store || row.evidence.status !== 'verified') return null;
  try {
    const result = await store.list({ category: 'unpause', tradeId: row.tradeId, limit: 100 });
    return {
      items: result.items
        .map((action) => incidentAction(row, action))
        .filter((item) => item !== null),
      partial: Boolean(result.nextCursor),
    };
  } catch {
    return null;
  }
}
