/** SPDX-License-Identifier: Apache-2.0 */
import type { Signer } from 'ethers';
import type { AgroasysEscrow } from '../types/typechain-types/src/AgroasysEscrow.sol/AgroasysEscrow';
import type { GovernanceResult, UnpauseProposal, PauseScope } from '../types/governance';
import { ContractError, getErrorMessage, ValidationError } from '../types/errors';

export async function readUnpauseProposal(contract: AgroasysEscrow): Promise<UnpauseProposal> {
  const proposal = await contract.unpauseProposal();
  return {
    scope: Number(proposal.scope) as PauseScope,
    tradeId: proposal.tradeId,
    incidentRef: proposal.incidentRef,
    approvalCount: proposal.approvalCount,
    executed: proposal.executed,
    createdAt: proposal.createdAt,
    proposer: proposal.proposer,
    epoch: proposal.epoch,
    proposalNonce: proposal.proposalNonce,
  };
}

/** The caller supplies the proposal it reviewed; never look up a replacement while signing. */
export async function executeUnpauseProposalAction(
  contract: AgroasysEscrow,
  method: 'approveUnpause' | 'cancelUnpauseProposal',
  expectedProposalNonce: bigint,
  signer: Signer,
): Promise<GovernanceResult> {
  if (
    typeof expectedProposalNonce !== 'bigint' ||
    expectedProposalNonce <= 0n ||
    expectedProposalNonce >= 2n ** 256n
  ) {
    throw new ValidationError('expectedProposalNonce must be a positive uint256');
  }
  try {
    const transaction = await contract.connect(signer)[method](expectedProposalNonce);
    const receipt = await transaction.wait();
    if (!receipt) throw new ContractError('Transaction receipt not available');
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber };
  } catch (error: unknown) {
    const message = getErrorMessage(error);
    const action = method === 'approveUnpause' ? 'approve unpause' : 'cancel unpause proposal';
    throw new ContractError(`Failed to ${action}: ${message}`, { error: message });
  }
}
