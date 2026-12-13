// SPDX-License-Identifier: Apache-2.0
import { getAddress, type Provider } from 'ethers';
import { AgroasysEscrow__factory } from '../types/typechain-types/factories/src/AgroasysEscrow.sol/AgroasysEscrow__factory';
import { resolveRecoveryRegistry } from './adminRecovery';

interface RecoveryProposalIdentity {
  nonce: bigint;
  hash: string;
  certificateHash: string;
  incidentRef: string;
}

/** Reads a complete, block-pinned containment episode from the immutable registry. */
export async function loadReconciliationEpisode(input: {
  provider: Provider;
  chainId: number;
  escrowAddress: string;
  tradeId: bigint;
  deploymentBlock: number;
  reviewBlock?: { number: number; hash: string };
  activeProposal?: RecoveryProposalIdentity;
}) {
  const { provider, deploymentBlock, activeProposal, tradeId } = input;
  const block = await provider.getBlock(input.reviewBlock?.number ?? 'latest');
  if (
    !Number.isSafeInteger(deploymentBlock) ||
    deploymentBlock < 1 ||
    !block?.hash ||
    block.number < deploymentBlock
  ) {
    throw new Error('Invalid deployment or review block');
  }
  if (input.reviewBlock && block.hash.toLowerCase() !== input.reviewBlock.hash.toLowerCase()) {
    throw new Error('Review block changed');
  }
  const chainId = BigInt(input.chainId);
  if ((await provider.getNetwork()).chainId !== chainId) throw new Error('Review chain mismatch');
  const escrowAddress = getAddress(input.escrowAddress);
  const [beforeDeployment, atDeployment] = await Promise.all([
    provider.getCode(escrowAddress, deploymentBlock - 1),
    provider.getCode(escrowAddress, deploymentBlock),
  ]);
  if (beforeDeployment !== '0x' || atDeployment === '0x') {
    throw new Error('Escrow deployment block does not match chain history');
  }
  const escrow = AgroasysEscrow__factory.connect(escrowAddress, provider);
  const registry = await resolveRecoveryRegistry(escrow);
  const registryAddress = getAddress(await registry.getAddress());
  const tag = { blockTag: block.number };
  const [protection, epoch, snapshot, nonce, age, lifetime, digest, pinnedRegistry] =
    await Promise.all([
      registry.protection(2, tradeId, tag),
      escrow.governanceEpoch(tag),
      registry.recoverySnapshot(tag),
      registry.proposalNonce(tag),
      registry.maxEvidenceAge(tag),
      registry.maxCertificateLifetime(tag),
      registry.verificationPolicyDigest(tag),
      escrow.recoveryRegistry(tag),
    ]);
  if (getAddress(pinnedRegistry) !== registryAddress) throw new Error('Recovery identity changed');
  const [, , , certificateHash] = snapshot;
  const matchesProposal = (current: typeof snapshot) => {
    if (!activeProposal) return !current[1];
    const [candidate, isActive, hash, certHash] = current;
    return (
      isActive &&
      !candidate.executed &&
      candidate.scope === 2n &&
      candidate.tradeId === tradeId &&
      candidate.epoch === epoch &&
      candidate.proposalNonce === activeProposal.nonce &&
      candidate.incidentRef.toLowerCase() === activeProposal.incidentRef.toLowerCase() &&
      hash.toLowerCase() === activeProposal.hash.toLowerCase() &&
      certHash.toLowerCase() === activeProposal.certificateHash.toLowerCase()
    );
  };
  if (!protection.restricted || !matchesProposal(snapshot)) {
    throw new Error('Recovery state changed or does not match the requested proposal');
  }

  const logs = await registry.queryFilter(
    registry.filters.ReconciliationContained(tradeId),
    deploymentBlock,
    block.number,
  );
  const selected = logs
    .filter((log) => log.args.episode === protection.episode)
    .sort(
      (a, b) =>
        a.blockNumber - b.blockNumber ||
        a.transactionIndex - b.transactionIndex ||
        a.index - b.index,
    );
  if (selected.length > 1000) throw new Error('Episode size exceeds review limit');
  const identities = new Set<string>();
  const entries = [];
  for (const log of selected) {
    const identity = `${log.blockHash}:${log.index}`;
    if (log.removed || identities.has(identity))
      throw new Error('Noncanonical or duplicate containment log');
    identities.add(identity);
    const containingBlock = await provider.getBlock(log.blockNumber);
    if (!containingBlock || containingBlock.hash !== log.blockHash)
      throw new Error('Containment block changed');
    entries.push({
      incidentRef: log.args.incidentRef,
      generation: log.args.generation,
      observedAt: containingBlock.timestamp,
    });
  }

  const reviewBlock = { number: block.number, hash: block.hash, timestamp: block.timestamp };
  async function assertCurrent() {
    const latest = await provider.getBlock('latest');
    if (!latest?.hash) throw new Error('Current recovery block unavailable');
    const currentTag = { blockTag: latest.number };
    const [current, currentEpoch, currentSnapshot, currentNonce] = await Promise.all([
      registry.protection(2, tradeId, currentTag),
      escrow.governanceEpoch(currentTag),
      registry.recoverySnapshot(currentTag),
      registry.proposalNonce(currentTag),
    ]);
    const [canonicalReview, canonicalCurrent] = await Promise.all([
      provider.getBlock(reviewBlock.number),
      provider.getBlock(latest.number),
    ]);
    if (
      !current.restricted ||
      current.episode !== protection.episode ||
      current.generation !== protection.generation ||
      current.incidentCommitment !== protection.incidentCommitment ||
      currentEpoch !== epoch ||
      currentNonce !== nonce ||
      !matchesProposal(currentSnapshot) ||
      canonicalReview?.hash !== reviewBlock.hash ||
      canonicalCurrent?.hash !== latest.hash
    ) {
      throw new Error('Recovery state changed during review');
    }
  }

  const certificate = activeProposal ? await registry.clearanceCertificate(tag) : undefined;
  return {
    state: {
      chainId,
      escrowAddress,
      registryAddress,
      tradeId,
      episode: protection.episode,
      generation: protection.generation,
      incidentCommitment: protection.incidentCommitment,
      governanceEpoch: epoch,
      proposalNonce: activeProposal?.nonce ?? nonce + 1n,
      maxEvidenceAge: age,
      maxCertificateLifetime: lifetime,
      verificationPolicyDigest: digest,
      entries,
    },
    certificate: certificate
      ? { expiresAt: Number(certificate.expiresAt), hash: certificateHash }
      : undefined,
    block: reviewBlock,
    assertCurrent,
  };
}
