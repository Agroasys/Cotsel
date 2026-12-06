/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import type { UnpauseProposalState } from './governanceStatusService';

export const UNPAUSE_SCOPES = ['GLOBAL', 'CLAIMS', 'TRADE'] as const;
export interface GovernanceUnpauseBinding {
  scope: (typeof UNPAUSE_SCOPES)[number];
  tradeId: string;
  incidentRef: string;
  proposalNonce?: string;
  proposalHash?: string;
}

function uint256(value: unknown, nonzero = false): value is string {
  return (
    typeof value === 'string' &&
    /^(0|[1-9][0-9]{0,77})$/.test(value) &&
    BigInt(value) < 2n ** 256n &&
    (!nonzero || BigInt(value) > 0n)
  );
}

export function normalizeUnpauseBinding(
  raw: unknown,
  requireNonce = false,
): GovernanceUnpauseBinding {
  const value = raw as Partial<GovernanceUnpauseBinding> | null;
  if (
    !value ||
    !UNPAUSE_SCOPES.includes(value.scope!) ||
    !uint256(value.tradeId) ||
    (value.scope !== 'TRADE' && value.tradeId !== '0') ||
    typeof value.incidentRef !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(value.incidentRef) ||
    /^0x0{64}$/i.test(value.incidentRef) ||
    (requireNonce &&
      (!uint256(value.proposalNonce, true) ||
        typeof value.proposalHash !== 'string' ||
        !/^0x[0-9a-fA-F]{64}$/.test(value.proposalHash) ||
        /^0x0{64}$/i.test(value.proposalHash))) ||
    (!requireNonce && (value.proposalNonce !== undefined || value.proposalHash !== undefined))
  ) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      'Unpause requires a scope, uint256 tradeId, nonzero bytes32 incidentRef and exact proposal nonce for approval or cancellation',
    );
  }
  return {
    scope: value.scope!,
    tradeId: value.tradeId,
    incidentRef: value.incidentRef.toLowerCase(),
    ...(requireNonce
      ? { proposalNonce: value.proposalNonce, proposalHash: value.proposalHash?.toLowerCase() }
      : {}),
  };
}

export function bindActiveUnpauseProposal(
  proposal: UnpauseProposalState,
  allowExpired = false,
): GovernanceUnpauseBinding {
  if (
    !proposal.hasActiveProposal ||
    proposal.executed ||
    !proposal.expiresAt ||
    !Number.isFinite(Date.parse(proposal.expiresAt)) ||
    (!allowExpired && Date.now() > Date.parse(proposal.expiresAt))
  ) {
    throw new GatewayError(409, 'CONFLICT', 'No active unexpired unpause proposal is available');
  }
  try {
    return normalizeUnpauseBinding(proposal, true);
  } catch {
    throw new GatewayError(409, 'CONFLICT', 'Unpause proposal identity could not be proven');
  }
}

export function sameUnpauseBinding(
  a: GovernanceUnpauseBinding,
  b: GovernanceUnpauseBinding,
): boolean {
  return (
    a.scope === b.scope &&
    a.tradeId === b.tradeId &&
    a.incidentRef === b.incidentRef &&
    a.proposalNonce === b.proposalNonce &&
    a.proposalHash === b.proposalHash
  );
}
