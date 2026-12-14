// SPDX-License-Identifier: Apache-2.0
import type { ContainmentRecoveryDecision } from './containmentRecovery';

export interface EpisodeReviewPolicy {
  schemaVersion: 'cotsel.reconciliation-clearance-policy.v1';
  maxEvidenceAgeSeconds: number;
  maxCertificateLifetimeSeconds: number;
  rulesVersion: string;
  publicKeys: Record<string, string>;
}
export interface EpisodeReviewState {
  chainId: bigint;
  escrowAddress: string;
  registryAddress: string;
  tradeId: bigint;
  episode: bigint;
  generation: bigint;
  incidentCommitment: string;
  governanceEpoch: bigint;
  proposalNonce: bigint;
  maxEvidenceAge: bigint;
  maxCertificateLifetime: bigint;
  verificationPolicyDigest: string;
  entries: Array<{ incidentRef: string; generation: bigint; observedAt: number }>;
}
export interface EpisodeReviewEvidence {
  schemaVersion: 'cotsel.reconciliation-episode-review.v1';
  records: Array<{ incidentRef: string; generation: string; bundle: unknown }>;
}

type ClearanceSummary = Extract<
  ContainmentRecoveryDecision,
  { decision: 'reconciliation_recovery_verified' }
>['evidence'];

export function episodePolicyDigest(policy: EpisodeReviewPolicy): string;
export function verifyReconciliationEpisode(input: {
  policy: EpisodeReviewPolicy;
  state: EpisodeReviewState;
  evidence: EpisodeReviewEvidence;
  incidentRef: string;
  expiresAt: number;
  now?: number;
}): {
  certificate: {
    chainId: bigint;
    escrowAddress: string;
    scope: number;
    tradeId: bigint;
    episode: bigint;
    protectionGeneration: bigint;
    incidentCommitment: string;
    evidenceDigest: string;
    verificationPolicyDigest: string;
    observedAt: number;
    expiresAt: number;
    proposalNonce: bigint;
    governanceEpoch: bigint;
  };
  incidentRef: string;
  evidenceDigest: string;
  incidents: Array<{ incidentRef: string; generation: string } & ClearanceSummary>;
};
