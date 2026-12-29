/** SPDX-License-Identifier: Apache-2.0 */
import type { Provider } from 'ethers';

export interface NonceOwner {
  address: string;
  nonce: number;
}

/** The final transaction that used a nonce. */
export interface NonceUser {
  hash: string;
  blockNumber: number;
  blockHash: string;
}

/**
 * The finalized transaction that used this nonce, as one node shows it. `null` while the node has none, or
 * cannot show it. The search starts at the newest final block, so a recent nonce needs only recent state.
 */
export async function findNonceUser(
  witness: Pick<Provider, 'getBlock' | 'getTransactionCount'>,
  { address, nonce }: NonceOwner,
  /** The newest block to look at. Without it, the newest final block of this node. */
  until?: number,
): Promise<NonceUser | null> {
  const isUsedAt = async (block: number) =>
    (await witness.getTransactionCount(address, block)) > nonce;
  const newest = until ?? (await witness.getBlock('finalized'))?.number;
  if (newest === undefined || !(await isUsedAt(newest))) return null;

  let used = newest;
  let unused = Math.max(0, used - 1);
  for (let step = 2; await isUsedAt(unused); step *= 2) {
    if (unused === 0) return null;
    used = unused;
    unused = Math.max(0, newest - step);
  }
  while (used - unused > 1) {
    const middle = Math.floor((used + unused) / 2);
    if (await isUsedAt(middle)) used = middle;
    else unused = middle;
  }
  const block = await witness.getBlock(used, true);
  const transaction = block?.prefetchedTransactions.find(
    (given) => given.from.toLowerCase() === address.toLowerCase() && given.nonce === nonce,
  );
  return block?.hash && transaction
    ? {
        hash: transaction.hash.toLowerCase(),
        blockNumber: block.number,
        blockHash: block.hash.toLowerCase(),
      }
    : null;
}
