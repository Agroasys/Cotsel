/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AgroasysEscrow__factory, OrderEscrowV2__factory } from '@agroasys/sdk';
import { EventFragment, Interface } from 'ethers';

export const abi = AgroasysEscrow__factory.createInterface();
const eventNames = [
  'Paused',
  'Unpaused',
  'ClaimsPaused',
  'ClaimsUnpaused',
  'TradePaused',
  'TradeUnpaused',
  'UnpauseProposed',
  'UnpauseProposalBound',
  'UnpauseApproved',
  'UnpauseProposalCancelled',
  'OracleDisabledEmergency',
  'OracleUpdateProposed',
  'OracleUpdateApproved',
  'OracleUpdated',
  'OracleUpdateProposalExpiredCancelled',
  'AdminChangeProposed',
  'AdminChangeApproved',
  'AdminChangeExecuted',
  'AdminChangeProposalCancelled',
  'RelayerUpdated',
  'TreasuryPayoutAddressUpdateProposed',
  'TreasuryPayoutAddressUpdateApproved',
  'TreasuryPayoutAddressUpdated',
  'TreasuryPayoutAddressUpdateProposalExpiredCancelled',
  'TreasuryClaimed',
  'TreasurySweepExecuted',
  'DisputeSolutionProposed',
  'DisputeApproved',
  'DisputeFinalized',
  'DisputeProposalExpiredCancelled',
] as const;
/**
 * Dispute actions are signed through the admin SDK and are not yet recorded as gateway
 * governance actions (#1030). Until they are, an unrecorded transaction whose
 * events are all dispute events is kept in the audit log as unrecorded dispute activity,
 * not raised as a critical unmatched-activity incident.
 */
const disputeEventNames = [
  'DisputeSolutionProposed',
  'DisputeApproved',
  'DisputeFinalized',
  'DisputeProposalExpiredCancelled',
] as const;
export const disputeTopics = new Set(disputeEventNames.map((name) => abi.getEvent(name).topicHash));
export const escrowTopics = new Set(
  eventNames.map((name) => {
    const event = abi.getEvent(name);
    if (!event) throw new Error(`Missing privileged activity event in the escrow ABI: ${name}`);
    return event.topicHash;
  }),
);
export const registryAbi = new Interface([
  'function recoveryRegistry() view returns (address)',
  'function escrow() view returns (address)',
  'event ProtectionAdvanced(uint8 indexed scope, uint256 indexed tradeId, uint256 generation)',
  'event ReconciliationContained(uint256 indexed tradeId, bytes32 indexed incidentRef, uint256 episode, uint256 generation, bytes32 incidentCommitment)',
  'event ReconciliationClearanceBound(uint256 indexed proposalNonce, bytes32 indexed certificateHash)',
  'event EmergencyTreasurySweepApproved(bytes32 indexed batchReference, bytes32 indexed intentHash, address indexed administrator, uint256 approvalCount)',
]);
export const emergencyApprovalEvent = registryAbi.getEvent('EmergencyTreasurySweepApproved')!;
const allRegistryTopics = new Set(
  registryAbi.fragments.filter(EventFragment.isFragment).map((event) => event.topicHash),
);
/**
 * What the monitor watches on each version. Version 2 takes its roles from the version 1 escrow, whose own scan sees
 * their changes. Here it watches what moves its fees, or agrees to it.
 */
export const watched = {
  escrow_v1: {
    escrowTopics,
    registryTopics: allRegistryTopics,
    sweepTopic: abi.getEvent('TreasurySweepExecuted').topicHash,
  },
  order_v2: (() => {
    const sweepTopic = OrderEscrowV2__factory.createInterface().getEvent('TreasurySwept').topicHash;
    return {
      escrowTopics: new Set([sweepTopic]),
      registryTopics: new Set([emergencyApprovalEvent.topicHash]),
      sweepTopic,
    };
  })(),
};
