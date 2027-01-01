/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import { Logger } from '../logging/logger';

export function toSafeInteger(value: bigint, field: string): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      `On-chain field '${field}' exceeds safe integer range`,
    );
  }

  return numeric;
}

// Hard upper bound on how many of the most-recent proposal IDs a single
// governance-status read will scan. Proposal IDs are minted sequentially
// on-chain (0..counter-1) and older entries necessarily resolve (execute,
// cancel, or expire), so active proposals cluster at the high end of the range.
// Bounding the scan keeps one dashboard read from fanning out an unbounded
// number of RPC calls as the on-chain counters grow.
const MAX_ACTIVE_PROPOSAL_SCAN = 256;

// Cap on how many proposal IDs are read from the RPC provider at once, so even
// a full-window scan issues a bounded number of simultaneous calls rather than
// firing the entire window in parallel.
const PROPOSAL_SCAN_CONCURRENCY = 16;

// Enumerate the most-recent window of sequentially minted proposal IDs and keep
// only the entries the contract still reports as active, so the gateway needs no
// off-chain mirror of governance proposals. Anything older than the window is
// treated as inactive (degraded behavior, surfaced via a warning log) because a
// sequential proposal that old has necessarily resolved or expired.
export async function collectActiveProposalIds(
  proposalSet: string,
  proposalCounter: bigint,
  chainTimeSeconds: bigint,
  governanceEpoch: bigint,
  loadProposal: (
    proposalId: bigint,
  ) => Promise<{ createdAt: bigint; executed: boolean; epoch: bigint }>,
  loadExpiry: (proposalId: bigint) => Promise<bigint>,
  loadCancelled: (proposalId: bigint) => Promise<boolean>,
): Promise<number[]> {
  const windowSize = BigInt(MAX_ACTIVE_PROPOSAL_SCAN);
  const windowStart = proposalCounter > windowSize ? proposalCounter - windowSize : 0n;

  if (windowStart > 0n) {
    Logger.warn('Governance proposal scan truncated to most-recent window', {
      proposalSet,
      proposalCounter: proposalCounter.toString(),
      scannedFromId: windowStart.toString(),
      windowSize: MAX_ACTIVE_PROPOSAL_SCAN,
    });
  }

  const ids: bigint[] = [];
  for (let id = windowStart; id < proposalCounter; id += 1n) {
    ids.push(id);
  }

  const active: number[] = [];
  for (let offset = 0; offset < ids.length; offset += PROPOSAL_SCAN_CONCURRENCY) {
    const snapshots = await Promise.all(
      ids.slice(offset, offset + PROPOSAL_SCAN_CONCURRENCY).map(async (proposalId) => {
        const [proposal, expiresAt, cancelled] = await Promise.all([
          loadProposal(proposalId),
          loadExpiry(proposalId),
          loadCancelled(proposalId),
        ]);

        const isActive =
          proposal.createdAt > 0n &&
          !proposal.executed &&
          !cancelled &&
          proposal.epoch === governanceEpoch &&
          expiresAt >= chainTimeSeconds;
        return isActive ? toSafeInteger(proposalId, 'proposalId') : null;
      }),
    );

    for (const value of snapshots) {
      if (value !== null) {
        active.push(value);
      }
    }
  }

  return active;
}
