/**
 * SPDX-License-Identifier: Apache-2.0
 */
export interface GovernanceStatusSnapshot {
  paused: boolean;
  claimsPaused: boolean;
  oracleActive: boolean;
  oracleAddress: string;
  treasuryAddress: string;
  treasuryPayoutAddress: string;
  governanceApprovalsRequired: number;
  governanceTimelockSeconds: number;
  requiredAdminCount: number;
  hasActiveUnpauseProposal: boolean;
  activeUnpauseApprovals: number;
  activeOracleProposalIds: number[];
  activeTreasuryPayoutReceiverProposalIds: number[];
}

export interface UnpauseProposalState {
  proposer?: string;
  proposalHash?: string | null;
  clearanceCertificateHash?: string | null;
  proposalNonce: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  hasActiveProposal: boolean;
  approvalCount: number;
  executed: boolean;
  /** The escrow's PauseScope and trade of the active proposal; null without one. */
  scope: 'GLOBAL' | 'CLAIMS' | 'TRADE' | null;
  tradeId: string | null;
  /** The proposal's bytes32 incidentRef; null without one. */
  incidentRef: string | null;
}

export interface GovernanceProposalState {
  expiresAt?: string;
  proposer?: string;
  proposalId: number;
  approvalCount: number;
  executed: boolean;
  cancelled: boolean;
  expired: boolean;
  etaSeconds: number;
  targetAddress: string;
}

export interface UnpauseProposal {
  proposalNonce: bigint;
  scope: bigint;
  tradeId: bigint;
  incidentRef: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  proposer: string;
  epoch: bigint;
}

export interface OracleUpdateProposal {
  newOracle: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  eta: bigint;
  proposer: string;
  emergencyFastTrack: boolean;
}

export interface TreasuryPayoutReceiverProposal {
  newPayoutReceiver: string;
  approvalCount: bigint;
  executed: boolean;
  createdAt: bigint;
  eta: bigint;
  proposer: string;
}

export interface EscrowGovernanceReader {
  checkReadiness(): Promise<void>;
  getGovernanceStatus(): Promise<GovernanceStatusSnapshot>;
}

export interface GovernanceMutationPreflightReader extends EscrowGovernanceReader {
  getUnpauseProposalState(): Promise<UnpauseProposalState>;
  getOracleProposalState(proposalId: number): Promise<GovernanceProposalState | null>;
  getTreasuryPayoutReceiverProposalState(
    proposalId: number,
  ): Promise<GovernanceProposalState | null>;
  getTreasuryClaimableBalance(): Promise<bigint>;
  hasApprovedUnpause(walletAddress: string): Promise<boolean>;
  hasApprovedOracleProposal(proposalId: number, walletAddress: string): Promise<boolean>;
  hasApprovedTreasuryPayoutReceiverProposal(
    proposalId: number,
    walletAddress: string,
  ): Promise<boolean>;
}

export type GovernanceContractShape = {
  paused(): Promise<boolean>;
  claimsPaused(): Promise<boolean>;
  oracleActive(): Promise<boolean>;
  oracleAddress(): Promise<string>;
  treasuryAddress(): Promise<string>;
  treasuryPayoutAddress(): Promise<string>;
  claimableUsdc(account: string): Promise<bigint>;
  governanceApprovals(): Promise<bigint>;
  governanceTimelock(): Promise<bigint>;
  requiredApprovals(): Promise<bigint>;
  GOVERNANCE_PROPOSAL_TTL(): Promise<bigint>;
  hasActiveUnpauseProposal(): Promise<boolean>;
  unpauseHasApproved(account: string): Promise<boolean>;
  unpauseProposal(): Promise<UnpauseProposal>;
  recoverySnapshot?(): Promise<{
    proposal: UnpauseProposal;
    hasActive: boolean;
    proposalHash: string;
    certificateHash: string;
  }>;
  proposalHash?(): Promise<string>;
  certificateHash?(): Promise<string>;
  oracleUpdateCounter(): Promise<bigint>;
  oracleUpdateHasApproved(id: bigint, account: string): Promise<boolean>;
  oracleUpdateProposals(id: bigint): Promise<OracleUpdateProposal>;
  oracleUpdateProposalExpiresAt(id: bigint): Promise<bigint>;
  oracleUpdateProposalCancelled(id: bigint): Promise<boolean>;
  treasuryPayoutAddressUpdateCounter(): Promise<bigint>;
  treasuryPayoutAddressUpdateHasApproved(id: bigint, account: string): Promise<boolean>;
  treasuryPayoutAddressUpdateProposals(id: bigint): Promise<TreasuryPayoutReceiverProposal>;
  treasuryPayoutAddressUpdateProposalExpiresAt(id: bigint): Promise<bigint>;
  treasuryPayoutAddressUpdateProposalCancelled(id: bigint): Promise<boolean>;
};
