// SPDX-License-Identifier: Apache-2.0
import { clearanceCertificateHash, loadReconciliationEpisode } from '@agroasys/sdk';
import { verifyReconciliationEpisode } from '@agroasys/shared-db/reconciliationEpisode';
import type {
  EpisodeReviewEvidence,
  EpisodeReviewPolicy,
} from '@agroasys/shared-db/reconciliationEpisode';
import { getAddress, isAddress, type Provider } from 'ethers';
import type { GatewayConfig } from '../config/env';
import { GatewayError } from '../errors';
import type { ContainmentEvidenceService } from './containmentEvidence';
import { withTimeout } from './downstreamTimeout';
import type { GovernanceUnpauseBinding } from './governanceUnpauseBinding';

type EpisodeInput = Parameters<typeof loadReconciliationEpisode>[0];
export type ClearanceEpisodeReader = (
  input: Pick<EpisodeInput, 'deploymentBlock' | 'tradeId' | 'activeProposal'>,
) => ReturnType<typeof loadReconciliationEpisode>;

interface ClearanceReviewInput {
  deploymentBlock: number;
  proposalHash: string;
  policy: EpisodeReviewPolicy;
  evidence: EpisodeReviewEvidence;
}

function refused(reason: string): GatewayError {
  return new GatewayError(
    409,
    'CONFLICT',
    'Complete reconciliation clearance could not be verified',
    {
      reason,
    },
  );
}

export function createClearanceEpisodeReader(
  config: GatewayConfig,
  provider: Provider,
): ClearanceEpisodeReader {
  return async (input) => {
    const configuredRegistry = config.governanceRecoveryRegistry;
    if (!configuredRegistry || !isAddress(configuredRegistry)) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Recovery registry is not configured');
    }
    const episode = await withTimeout(
      loadReconciliationEpisode({
        ...input,
        provider,
        chainId: config.chainId,
        escrowAddress: config.escrowAddress,
      }),
      config.rpcReadTimeoutMs,
      'Reconciliation clearance chain state is unavailable',
    );
    if (episode.state.registryAddress !== getAddress(configuredRegistry)) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Recovery registry identity changed');
    }
    return episode;
  };
}

export async function requireClearanceReview(input: {
  raw: unknown;
  binding: GovernanceUnpauseBinding;
  certificateHash: string;
  readEpisode?: ClearanceEpisodeReader;
  live: ContainmentEvidenceService;
  timeoutMs: number;
}) {
  const { binding, certificateHash, readEpisode, live } = input;
  const review = input.raw as Partial<ClearanceReviewInput> | undefined;
  if (
    !review ||
    typeof review.deploymentBlock !== 'number' ||
    !Number.isSafeInteger(review.deploymentBlock) ||
    review.deploymentBlock < 1 ||
    !review.policy ||
    !review.evidence
  ) {
    throw refused('clearance_review_required');
  }
  if (
    typeof review.proposalHash !== 'string' ||
    review.proposalHash.toLowerCase() !== binding.proposalHash
  ) {
    throw refused('clearance_proposal_changed');
  }
  if (
    binding.scope !== 'TRADE' ||
    !binding.proposalNonce ||
    !binding.proposalHash ||
    !/^0x[0-9a-f]{64}$/i.test(certificateHash)
  ) {
    throw refused('clearance_proposal_invalid');
  }
  if (!readEpisode) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Reconciliation clearance review is unavailable',
    );
  }

  const episode = await readEpisode({
    deploymentBlock: review.deploymentBlock,
    tradeId: BigInt(binding.tradeId),
    activeProposal: {
      nonce: BigInt(binding.proposalNonce),
      hash: binding.proposalHash,
      certificateHash,
      incidentRef: binding.incidentRef,
    },
  }).catch((error: unknown) => {
    if (error instanceof GatewayError) throw error;
    throw refused('clearance_chain_state_unverified');
  });
  const certificate = episode.certificate;
  if (
    !certificate ||
    certificate.hash.toLowerCase() !== certificateHash.toLowerCase() ||
    certificate.expiresAt <= episode.block.timestamp
  ) {
    throw refused('clearance_certificate_invalid');
  }

  const expiresAt = certificate.expiresAt;
  const policy = review.policy;
  const evidence = review.evidence;
  function verifyBoundEvidence() {
    try {
      const verified = verifyReconciliationEpisode({
        policy,
        evidence,
        state: episode.state,
        incidentRef: binding.incidentRef,
        expiresAt,
      });
      if (
        clearanceCertificateHash(verified.certificate).toLowerCase() !==
        certificateHash.toLowerCase()
      ) {
        throw refused('clearance_certificate_mismatch');
      }
      return verified;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw refused('clearance_evidence_invalid');
    }
  }

  const verified = verifyBoundEvidence();
  const currentIncident = verified.incidents[verified.incidents.length - 1];
  async function revalidate() {
    // The current signed reconciliation state is authoritative for the latest
    // containment. Earlier entries are verified against the certificate itself.
    const current = await live.requireRecovery({
      tradeId: binding.tradeId,
      incidentRef: currentIncident.incidentRef,
    });
    if (
      current.decision !== 'reconciliation_recovery_verified' ||
      current.evidence.episode !== currentIncident.episode ||
      current.evidence.clearedRunKey !== currentIncident.clearedRunKey ||
      !current.evidence.latestCompletedAt ||
      !currentIncident.latestCompletedAt ||
      current.evidence.latestCompletedAt < currentIncident.latestCompletedAt ||
      (current.evidence.latestCompletedAt === currentIncident.latestCompletedAt &&
        current.evidence.manifestDigest !== currentIncident.manifestDigest)
    ) {
      throw refused('clearance_evidence_superseded');
    }
    try {
      await withTimeout(
        episode.assertCurrent(),
        input.timeoutMs,
        'Current clearance state is unavailable',
      );
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw refused('clearance_chain_state_changed');
    }
    if (Date.now() >= expiresAt * 1000) throw refused('clearance_certificate_expired');
  }

  await revalidate();
  return {
    evidence: {
      decision: 'reconciliation_episode_verified',
      tradeId: binding.tradeId,
      incidentRef: binding.incidentRef,
      currentIncidentRef: currentIncident.incidentRef,
      certificateHash,
      evidenceDigest: verified.evidenceDigest,
      reviewBlock: episode.block,
      policyDigest: verified.certificate.verificationPolicyDigest,
      incidents: verified.incidents,
    },
    revalidate,
  };
}
