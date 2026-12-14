// SPDX-License-Identifier: Apache-2.0
import { loadReconciliationEpisode as readEpisode } from '@agroasys/sdk';
import type { Provider } from 'ethers';

/** Loads a complete reconciliation episode for an unsigned proposal review. */
export async function loadReconciliationEpisode(input: {
  provider: Provider;
  chainId: number;
  escrowAddress: string;
  tradeId: bigint;
  deploymentBlock: number;
  asOfBlock: number;
  asOfBlockHash: string;
}) {
  const { asOfBlock, asOfBlockHash, ...context } = input;
  const { state, assertCurrent } = await readEpisode({
    ...context,
    reviewBlock: { number: asOfBlock, hash: asOfBlockHash },
  });
  await assertCurrent();
  const { proposalNonce, ...episode } = state;
  return { ...episode, nextProposalNonce: proposalNonce };
}
