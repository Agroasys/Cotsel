/** SPDX-License-Identifier: Apache-2.0 */
import { AgroasysEscrow__factory, resolveRecoveryRegistry } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import type { GatewayConfig } from '../config/env';
import { GovernanceStatusService, type GovernanceContractShape } from './governanceStatusService';

export function createGovernanceStatusService(config: GatewayConfig): GovernanceStatusService {
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
    stallTimeoutMs: Math.max(250, Math.floor(config.rpcReadTimeoutMs / 2)),
  });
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
