// SPDX-License-Identifier: Apache-2.0
import { getAddress, type Provider } from 'ethers';
import { AgroasysEscrow__factory, resolveRecoveryRegistry } from '@agroasys/sdk';
import type { EpisodeReviewState } from './reconciliationEpisodeReview';

/** Read-only, block-pinned recovery state. A missing log or changed chain refuses the review. */
export async function loadReconciliationEpisode(input: {
  provider: Provider;
  chainId: number;
  escrowAddress: string;
  tradeId: bigint;
  deploymentBlock: number;
  asOfBlock: number;
  asOfBlockHash: string;
}): Promise<EpisodeReviewState> {
  const { provider, deploymentBlock, asOfBlock } = input;
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1
    || !Number.isSafeInteger(asOfBlock) || asOfBlock < deploymentBlock) {
    throw new Error('Invalid explicit deployment or review block');
  }
  if ((await provider.getNetwork()).chainId !== BigInt(input.chainId)) throw new Error('Review chain mismatch');
  const block = await provider.getBlock(asOfBlock);
  if (!block?.hash || block.hash.toLowerCase() !== input.asOfBlockHash.toLowerCase()) throw new Error('Review block changed');
  const escrowAddress = getAddress(input.escrowAddress);
  if (await provider.getCode(escrowAddress, deploymentBlock - 1) !== '0x'
    || await provider.getCode(escrowAddress, deploymentBlock) === '0x') {
    throw new Error('Escrow deployment block does not match chain history');
  }
  const escrow = AgroasysEscrow__factory.connect(escrowAddress, provider);
  const registryAddress = await escrow.recoveryRegistry({ blockTag: asOfBlock });
  const registry = await resolveRecoveryRegistry(escrow);
  if (getAddress(registryAddress) !== getAddress(await registry.getAddress())) throw new Error('Recovery identity changed');
  const tag = { blockTag: asOfBlock };
  const [protection, epoch, nonce, age, lifetime, digest, active] = await Promise.all([
    registry.protection(2, input.tradeId, tag), escrow.governanceEpoch(tag),
    registry.proposalNonce(tag), registry.maxEvidenceAge(tag), registry.maxCertificateLifetime(tag),
    registry.verificationPolicyDigest(tag), registry.hasActiveUnpauseProposal(tag),
  ]);
  if (!protection.restricted || active) throw new Error('Require a restricted trade and no active recovery proposal');
  const logs = await registry.queryFilter(registry.filters.ReconciliationContained(input.tradeId), deploymentBlock, asOfBlock);
  const selected = logs.filter((log) => log.args.episode === protection.episode)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.index - b.index);
  const identities = new Set<string>();
  const entries = [];
  for (const log of selected) {
    const identity = `${log.blockHash}:${log.index}`;
    if (log.removed || identities.has(identity)) throw new Error('Noncanonical or duplicate containment log');
    identities.add(identity);
    const containingBlock = await provider.getBlock(log.blockNumber);
    if (!containingBlock || containingBlock.hash !== log.blockHash) throw new Error('Containment block changed');
    entries.push({ incidentRef: log.args.incidentRef, generation: log.args.generation, observedAt: containingBlock.timestamp });
  }
  // The pure verifier reconstructs the complete rolling commitment from these ordered entries.
  const current = await registry.protection(2, input.tradeId);
  if (!current.restricted || current.generation !== protection.generation
    || current.incidentCommitment !== protection.incidentCommitment
    || await escrow.governanceEpoch() !== epoch || await registry.proposalNonce() !== nonce
    || await registry.hasActiveUnpauseProposal()
    || (await provider.getBlock(asOfBlock))?.hash !== block.hash) throw new Error('Recovery state changed during review');
  return { chainId: BigInt(input.chainId), escrowAddress, registryAddress, tradeId: input.tradeId,
    episode: protection.episode, generation: protection.generation, incidentCommitment: protection.incidentCommitment,
    governanceEpoch: epoch, nextProposalNonce: nonce + 1n, maxEvidenceAge: age,
    maxCertificateLifetime: lifetime, verificationPolicyDigest: digest, entries };
}
