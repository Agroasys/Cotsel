/** SPDX-License-Identifier: Apache-2.0 */
import { getAddress, isHexString, ZeroAddress, ZeroHash, type Signer } from 'ethers';
import { EscrowRecoveryRegistry__factory } from '../types/typechain-types/factories/src/EscrowRecoveryRegistry.sol/EscrowRecoveryRegistry__factory';
import type { AgroasysEscrow } from '../types/typechain-types/src/AgroasysEscrow.sol/AgroasysEscrow';
import type { GovernanceResult, UnpauseProposal, PauseScope } from '../types/governance';
import { ContractError, getErrorMessage, ValidationError } from '../types/errors';

/** Resolve only the immutable module belonging to this escrow. Never accept a caller-selected module. */
export async function resolveRecoveryRegistry(
  contract: Pick<AgroasysEscrow, 'recoveryRegistry' | 'getAddress' | 'runner'>,
) {
  const escrowAddress = getAddress(await contract.getAddress());
  const address = getAddress(await contract.recoveryRegistry());
  if (address === ZeroAddress || address === escrowAddress)
    throw new ValidationError('Invalid recovery module identity');
  const registry = EscrowRecoveryRegistry__factory.connect(address, contract.runner);
  if (getAddress(await registry.escrow()) !== escrowAddress) {
    throw new ValidationError('Recovery module belongs to another escrow');
  }
  return registry;
}

export async function readUnpauseProposal(contract: AgroasysEscrow): Promise<UnpauseProposal> {
  const snapshot = await (await resolveRecoveryRegistry(contract)).recoverySnapshot();
  const proposal = snapshot[0];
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
    proposalHash: snapshot[2],
  };
}

/** The caller supplies the proposal it reviewed; never look up a replacement while signing. */
export async function executeUnpauseProposalAction(
  contract: AgroasysEscrow,
  method: 'approveUnpause' | 'cancelUnpauseProposal',
  expectedProposalNonce: bigint,
  expectedProposalHash: string,
  signer: Signer,
): Promise<GovernanceResult> {
  if (
    typeof expectedProposalNonce !== 'bigint' ||
    expectedProposalNonce <= 0n ||
    expectedProposalNonce >= 2n ** 256n
  ) {
    throw new ValidationError('expectedProposalNonce must be a positive uint256');
  }
  if (!isHexString(expectedProposalHash, 32) || expectedProposalHash === ZeroHash) {
    throw new ValidationError('expectedProposalHash must be a nonzero bytes32');
  }
  try {
    const registry = await resolveRecoveryRegistry(contract);
    const transaction = await registry
      .connect(signer)
      [method](expectedProposalNonce, expectedProposalHash);
    const receipt = await transaction.wait();
    if (!receipt) throw new ContractError('Transaction receipt not available');
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber };
  } catch (error: unknown) {
    const message = getErrorMessage(error);
    const action = method === 'approveUnpause' ? 'approve unpause' : 'cancel unpause proposal';
    throw new ContractError(`Failed to ${action}: ${message}`, { error: message });
  }
}
