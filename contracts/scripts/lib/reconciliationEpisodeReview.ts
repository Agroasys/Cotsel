// SPDX-License-Identifier: Apache-2.0
import {
  verifyReconciliationEpisode,
  type EpisodeReviewState,
} from '@agroasys/shared-db/reconciliationEpisode';
import { clearanceCertificateHash, encodeClearanceCertificate } from '@agroasys/sdk';

export { episodePolicyDigest } from '@agroasys/shared-db/reconciliationEpisode';
export type {
  EpisodeReviewEvidence,
  EpisodeReviewPolicy,
  EpisodeReviewState,
} from '@agroasys/shared-db/reconciliationEpisode';

export function reviewReconciliationEpisode(
  input: Omit<Parameters<typeof verifyReconciliationEpisode>[0], 'state'> & {
    state: Omit<EpisodeReviewState, 'proposalNonce'> & { nextProposalNonce: bigint };
  },
) {
  const review = verifyReconciliationEpisode({
    ...input,
    state: { ...input.state, proposalNonce: input.state.nextProposalNonce },
  });
  return {
    ...review,
    certificateHash: clearanceCertificateHash(review.certificate),
    encodedCertificate: encodeClearanceCertificate(review.certificate),
    signingAuthorized: false as const,
  };
}
