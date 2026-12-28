/** SPDX-License-Identifier: Apache-2.0 */
import { encodeBytes32String } from 'ethers';
import { incidentAction, incidentActions } from '../src/core/incidentActions';
import type { VerifiedContainment } from '../src/core/containmentEvidence';
import type { GovernanceActionRecord } from '../src/core/governanceStore';
import { createInMemoryGovernanceActionStore } from '../src/core/governanceInMemoryStore';
const at = '2026-12-01T01:23:00.000Z';
const row: VerifiedContainment = {
  tradeId: '42',
  incidentReference: 'RECON-42',
  state: 'RECONCILED_PENDING_APPROVAL',
  openedRunKey: 'open',
  openedAt: at,
  qualifyingCodes: ['AMOUNT_MISMATCH'],
  clearedRunKey: 'clear',
  rulesVersion: 'v1',
  findings: [],
  evidence: { status: 'verified', reason: null },
};
const action: GovernanceActionRecord = {
  actionId: 'a1',
  intentKey: 'key',
  proposalId: 1,
  category: 'unpause',
  status: 'broadcast',
  flowType: 'direct_sign',
  contractMethod: 'approveUnpause',
  txHash: '0x' + 'a'.repeat(64),
  blockNumber: null,
  tradeId: '42',
  chainId: '31337',
  targetAddress: null,
  broadcastAt: at,
  createdAt: at,
  expiresAt: at,
  executedAt: null,
  requestId: 'req1',
  correlationId: 'cid',
  errorCode: null,
  errorMessage: null,
  audit: {
    reason: 'Recheck',
    ticketRef: 'ticket',
    actorSessionId: 'private',
    actorWallet: null,
    actorRole: 'admin',
    requestedBy: 'reviewer',
    createdAt: at,
    evidenceLinks: [],
    unpauseBinding: { scope: 'TRADE', tradeId: '42', incidentRef: encodeBytes32String('RECON-42') },
    reconciliationEvidenceCheck: {
      status: 'verified',
      decision: 'reconciliation_recovery_verified',
      checkedAt: at,
      evidence: { incidentReference: 'RECON-42', clearedRunKey: 'clear' },
    },
  },
};
test('links a signed clearance to its own incident and records the subsequent check separately from finality', async () => {
  const store = createInMemoryGovernanceActionStore();
  await store.save(action);
  const result = await incidentActions(row, store);
  expect(result?.items).toHaveLength(1);
  expect(result?.items[0]).toMatchObject({
    recheck: 'verified',
    status: 'broadcast',
    clearedRunKey: 'clear',
    requestedBy: 'reviewer',
  });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(incidentAction({ ...row, tradeId: '43' }, action)).toBeNull();
  expect(incidentAction({ ...row, incidentReference: 'RECON-43' }, action)).toBeNull();
  expect(incidentAction({ ...row, clearedRunKey: 'changed' }, action)).toMatchObject({
    recheck: 'unmatched',
    clearedRunKey: null,
  });
  expect(
    incidentAction({ ...row, evidence: { status: 'failed', reason: 'mismatch' } }, action),
  ).toBeNull();
  expect(
    incidentAction(row, {
      ...action,
      audit: { ...action.audit, reconciliationEvidenceCheck: { status: 'failed', checkedAt: at } },
    }),
  ).toMatchObject({ recheck: 'failed', clearedRunKey: null });
});

test('links an episode clearance through the incident its evidence names', () => {
  const commitment = '0x' + 'e'.repeat(64);
  const episode = (currentIncidentRef: string, decision = 'reconciliation_episode_verified') => ({
    ...action,
    audit: {
      ...action.audit,
      unpauseBinding: { scope: 'TRADE' as const, tradeId: '42', incidentRef: commitment },
      reconciliationEvidence: { decision, currentIncidentRef },
    },
  });
  const current = encodeBytes32String('RECON-42');
  expect(incidentAction(row, episode(current))).toMatchObject({ actionId: 'a1' });
  expect(incidentAction(row, episode(encodeBytes32String('RECON-43')))).toBeNull();
  expect(incidentAction(row, episode(current, 'unverified'))).toBeNull();
});
