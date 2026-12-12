/** SPDX-License-Identifier: Apache-2.0 */
import type { GovernanceActionRecord } from '../../src/core/governanceStore';
import { buildSigningPayloadDraft, finalizeSigningPayload } from '../../src/core/governanceSigning';
import { baseTestGatewayConfig } from '../support/testConfig';

export function buildGovernanceTestAction(): GovernanceActionRecord {
  const signer = '0x00000000000000000000000000000000000000AA';
  const contract = '0x00000000000000000000000000000000000000ff';
  const action: GovernanceActionRecord = {
    actionId: 'action-1',
    intentKey: 'v1|pause||||31337|signer',
    intentHash: 'a'.repeat(64),
    proposalId: null,
    category: 'pause',
    status: 'prepared',
    flowType: 'direct_sign',
    contractMethod: 'pause',
    txHash: null,
    blockNumber: null,
    tradeId: null,
    chainId: '31337',
    targetAddress: null,
    broadcastAt: null,
    createdAt: '2026-09-12T08:00:00.000Z',
    expiresAt: '2026-09-12T09:00:00.000Z',
    executedAt: null,
    requestId: 'req-1',
    correlationId: 'corr-1',
    idempotencyKey: 'idem-1',
    actorId: 'acct-admin-1',
    endpoint: '/governance/pause/prepare',
    errorCode: null,
    errorMessage: null,
    finalSignerWallet: null,
    verificationState: 'not_started',
    verificationError: null,
    verifiedAt: null,
    monitoringState: 'not_started',
    audit: {
      reason: 'Prepare witnessed hardware-wallet governance action.',
      evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/COTSEL-641' }],
      ticketRef: 'COTSEL-641',
      actorSessionId: 'sha256:session',
      actorAccountId: 'acct-admin-1',
      actorWallet: signer,
      actorRole: 'admin',
      createdAt: '2026-09-12T08:00:00.000Z',
      requestedBy: 'user-admin-1',
      signerBindingId: 'binding-admin-1',
      signerActionClass: 'governance',
      signerEnvironment: 'staging',
      signerPolicyResult: 'authorized',
      signerBindingWallet: signer,
    },
    signing: null,
  };
  action.signing = finalizeSigningPayload(
    buildSigningPayloadDraft(
      { ...baseTestGatewayConfig, chainId: 31337, escrowAddress: contract },
      {
        actionId: action.actionId,
        intentKey: action.intentKey,
        actionType: action.category,
        contractMethod: action.contractMethod,
        proposalId: action.proposalId,
        targetAddress: action.targetAddress,
        expiresAt: action.expiresAt!,
        auditReference: action.audit.ticketRef,
        nonce: 7,
      },
      signer,
    ),
    {
      chainId: 31337,
      blockNumber: 1,
      blockHash: `0x${'1'.repeat(64)}`,
      simulatedAt: '2026-09-12T08:00:00.000Z',
      providerIdentity: `sha256:${'a'.repeat(64)}`,
      result: 'success',
      returnDataHash: 'b'.repeat(64),
      pointInTimeOnly: true,
    },
  );
  return action;
}
