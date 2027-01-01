/** SPDX-License-Identifier: Apache-2.0 */
import { AgroasysEscrow__factory, resolveRecoveryRegistry } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { withTimeout } from './downstreamTimeout';
import type { GatewayConfig } from '../config/env';
import { GovernanceStatusService, type GovernanceContractShape } from './governanceStatusService';

export function createGovernanceStatusService(
  config: GatewayConfig,
  provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
    stallTimeoutMs: Math.max(250, Math.floor(config.rpcReadTimeoutMs / 2)),
  }),
): GovernanceStatusService {
  const contract = AgroasysEscrow__factory.connect(config.escrowAddress, provider);
  const recovery = {
    async recoverySnapshot() {
      const snapshot = await (await resolveRecoveryRegistry(contract)).recoverySnapshot();
      return {
        proposal: snapshot[0],
        hasActive: snapshot[1],
        proposalHash: snapshot[2],
        certificateHash: snapshot[3],
      };
    },
    async proposalHash() {
      return (await resolveRecoveryRegistry(contract)).proposalHash();
    },
    async certificateHash() {
      return (await resolveRecoveryRegistry(contract)).certificateHash();
    },
    async clearanceCertificate() {
      return (await resolveRecoveryRegistry(contract)).clearanceCertificate();
    },
    async proposalProtectionChanged(scope: bigint, tradeId: bigint) {
      const registry = await resolveRecoveryRegistry(contract);
      const [atProposal, current] = await Promise.all([
        registry.proposalProtectionGeneration(),
        registry.protection(scope, tradeId),
      ]);
      return atProposal !== current.generation;
    },
    async hasActiveUnpauseProposal() {
      return (await resolveRecoveryRegistry(contract)).hasActiveUnpauseProposal();
    },
    async unpauseProposal() {
      return (await resolveRecoveryRegistry(contract)).unpauseProposal();
    },
    async unpauseHasApproved(account: string) {
      return (await resolveRecoveryRegistry(contract)).unpauseHasApproved(account);
    },
  };
  return new GovernanceStatusService(
    provider,
    contract as unknown as GovernanceContractShape,
    config.chainId,
    config.rpcReadTimeoutMs,
    recovery,
  );
}

type ReviewTarget =
  | { category: 'oracle' | 'payout'; id: number }
  | { category: 'unpause'; nonce: string; proposalHash: string };
export type ApprovalSimulation = (proposal: ReviewTarget, signer: string) => Promise<boolean>;

// Only eth_call against the configured escrow or its verified recovery registry.
// The contract checks live authority, epoch, protection generation and clearance.
export function createApprovalSimulation(
  config: GatewayConfig,
  provider: ReturnType<typeof createManagedRpcProvider>,
): ApprovalSimulation {
  const escrow = AgroasysEscrow__factory.connect(config.escrowAddress, provider);
  const simulate: ApprovalSimulation = async (proposal, from) => {
    if (proposal.category === 'unpause') {
      const registry = await resolveRecoveryRegistry(escrow);
      await registry.approveUnpause.staticCall(proposal.nonce, proposal.proposalHash, { from });
    } else if (proposal.category === 'oracle') {
      await escrow.approveOracleUpdate.staticCall(proposal.id, { from });
    } else {
      await escrow.approveTreasuryPayoutAddressUpdate.staticCall(proposal.id, { from });
    }
    return true;
  };
  return (proposal, signer) =>
    withTimeout(simulate(proposal, signer), config.rpcReadTimeoutMs, 'Review simulation timed out');
}
