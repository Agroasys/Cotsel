/** SPDX-License-Identifier: Apache-2.0 */
/** The result of one run, which reads one scope. */
export interface TreasuryIngestionResult {
  fetched: number;
  inserted: number;
  /** The finalized head the run was bounded by, and the anchor for its evidence. */
  stableBlockNumber: number | null;
  /** The highest block the indexer had processed when the run started. */
  indexerProcessedBlockNumber: number | null;
  /**
   * The height this run actually read through -- the lowest of its cursors,
   * not the window it was aiming at. A run capped by `TREASURY_INGEST_MAX_EVENTS`
   * stops below `toBlock`, and reporting the target here would claim coverage of
   * a range nothing read.
   */
  ingestedThroughBlockNumber: number | null;
  /**
   * Whether every cursor of the run reached the end of the bounded window. A run can
   * succeed without exhausting it, which is progress but not coverage: only an
   * exhausted window may advance the freshness watermark.
   */
  windowExhausted: boolean;
  /** The next blocks of the scope that was read. Those of the other scope are null. */
  nextTradeBlockNumber: number | null;
  nextClaimBlockNumber: number | null;
  nextOrderV2BlockNumber: number | null;
  /** Set when the run refused to ingest; `fetched` is then 0 by construction. */
  blockedReason: string | null;
}

/**
 * The resume height is the first block not fully consumed, so coverage is
 * everything strictly below it. A cursor still at 0 has proved nothing, which
 * is `null` rather than block 0.
 */
export function provenCoverage(nextBlockNumber: number): number | null {
  return nextBlockNumber > 0 ? nextBlockNumber - 1 : null;
}

/** All cursors advance in one run, so the weakest one bounds the run's claim. */
export function lowestCoverage(coverages: Array<number | null>): number | null {
  return coverages.reduce((lowest, coverage) =>
    lowest === null || coverage === null ? null : Math.min(lowest, coverage),
  );
}

export interface WindowOutcome {
  fetched: number;
  inserted: number;
  nextBlockNumber: number;
}

/**
 * A partly consumed block is re-read rather than stepped over. Re-reading is
 * free of consequence because `entry_key` makes every upsert idempotent,
 * whereas stepping over loses whatever the run did not reach.
 */
export function resolveNextBlock(input: {
  fromBlock: number;
  toBlock: number;
  lastBlockNumber: number | null;
  exhausted: boolean;
  stoppedAtBlock: number | null;
}): number {
  if (input.stoppedAtBlock !== null) {
    return input.stoppedAtBlock;
  }

  if (input.exhausted) {
    return Math.max(input.fromBlock, input.toBlock + 1);
  }

  return input.lastBlockNumber ?? input.fromBlock;
}
