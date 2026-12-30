import type { PoolClient } from 'pg';
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * WP-4 B-09 / FAIL-10: the one place that answers "is treasury's chain
 * evidence current enough to act on".
 *
 * Treasury published two health signals and neither knew anything about
 * ingestion. A stopped ingester therefore stayed green indefinitely while
 * export, realization and close kept clearing entries against fee evidence that
 * had stopped advancing. The gap was not that the data was wrong; it was that
 * nothing could tell the difference between "caught up" and "not running".
 *
 * Freshness is deliberately assessed from the cursor rather than from a live
 * chain read. Readiness is probed continuously and must not depend on the
 * settlement RPC being reachable -- an RPC outage is what *causes* staleness,
 * so making the detector depend on it would silence the alarm exactly when it
 * matters. Callers that already hold a finalized head pass it in and get the
 * block-lag check as well.
 */
import { config } from '../config';
import {
  listIngestionCursorStates,
  type IngestionCursorState,
} from '../database/queries/ingestion';
import { SCOPE_CURSORS, type SettlementScope } from './settlementScope';

/**
 * `NEVER_RUN` is separated from `STALE` because they call for different
 * operator action: one is a deployment that has not started ingesting, the
 * other is an ingester that stopped. Both block.
 */
export type IngestionFreshnessStatus = 'FRESH' | 'STALE' | 'NEVER_RUN' | 'UNKNOWN';

export interface IngestionFreshnessAssessment {
  status: IngestionFreshnessStatus;
  lastSuccessAt: Date | null;
  ageSeconds: number | null;
  maxAgeSeconds: number;
  lagBlocks: number | null;
  maxLagBlocks: number;
  ingestedThroughBlockNumber: number | null;
  stableBlockNumber: number | null;
  consecutiveFailureCount: number;
  lastBlockedReason: string | null;
  /**
   * A fee left the chain and the blocks after it were not all read again. Nobody can say yet if it came back, so no
   * export may state what the total is. Payouts are judged entry by entry and do not wait for this.
   */
  isCatchingUp: boolean;
  blockedReasons: string[];
}

const LAST_FAILED_ATTEMPT_MESSAGE =
  'Last ingestion attempt failed; use the ingestion run evidence or service logs for details.';

interface CursorStateReader {
  listStates(cursorNames: string[]): Promise<IngestionCursorState[]>;
}

export class TreasuryIngestionFreshnessService {
  private readonly reader: CursorStateReader;
  private readonly now: () => Date;
  private readonly maxAgeSeconds: number;
  private readonly maxLagBlocks: number;

  constructor(deps?: {
    reader?: CursorStateReader;
    now?: () => Date;
    maxAgeSeconds?: number;
    maxLagBlocks?: number;
  }) {
    this.reader = deps?.reader ?? { listStates: listIngestionCursorStates };
    this.now = deps?.now ?? (() => new Date());
    this.maxAgeSeconds = deps?.maxAgeSeconds ?? config.ingestionMaxAgeSeconds;
    this.maxLagBlocks = deps?.maxLagBlocks ?? config.ingestionMaxLagBlocks;
  }

  async assess(
    scope: SettlementScope,
    options?: { stableBlockNumber?: number | null; executor?: PoolClient },
  ): Promise<IngestionFreshnessAssessment> {
    const cursors = SCOPE_CURSORS[scope];
    const stableBlockNumber = options?.stableBlockNumber ?? null;
    let states: IngestionCursorState[];

    try {
      states = options?.executor
        ? await listIngestionCursorStates(cursors, options.executor)
        : await this.reader.listStates(cursors);
    } catch {
      // The store that holds the answer is unreachable, so the honest verdict
      // is that freshness is unknown -- and unknown blocks, like every other
      // undetermined control on this path.
      return this.unknown(stableBlockNumber);
    }

    const missingCursors = cursors.filter(
      (cursorName) => !states.some((state) => state.cursorName === cursorName),
    );
    const neverSucceeded = states.filter((state) => state.lastSuccessAt === null);

    // The cursors of a scope advance in the same run, so the weakest one governs: a fresh
    // trade cursor beside a stalled claim cursor is a stalled ingester.
    const lastSuccessAt = states.reduce<Date | null>((oldest, state) => {
      if (!state.lastSuccessAt) {
        return oldest;
      }
      return oldest === null || state.lastSuccessAt < oldest ? state.lastSuccessAt : oldest;
    }, null);
    const consecutiveFailureCount = states.reduce(
      (highest, state) => Math.max(highest, state.consecutiveFailureCount),
      0,
    );
    const lastBlockedReason =
      states.find((state) => state.lastBlockedReason !== null)?.lastBlockedReason ?? null;
    const lastPartialReason =
      states.find((state) => state.lastPartialReason !== null)?.lastPartialReason ?? null;
    const ingestedThroughBlockNumber = states.reduce<number | null>((lowest, state) => {
      if (state.lastIngestedThroughBlockNumber === null) {
        return lowest;
      }
      return lowest === null || state.lastIngestedThroughBlockNumber < lowest
        ? state.lastIngestedThroughBlockNumber
        : lowest;
    }, null);

    const isCatchingUp = states.some(
      (state) =>
        (state.lastIngestedThroughBlockNumber !== null &&
          state.nextBlockNumber <= state.lastIngestedThroughBlockNumber) ||
        // The first part of a second reading takes the coverage back too, so that comparison no longer shows it.
        (scope === 'V2' && state.lastPartialReason !== null),
    );

    if (missingCursors.length > 0 || neverSucceeded.length > 0 || lastSuccessAt === null) {
      const namedCursors = [
        ...missingCursors,
        ...neverSucceeded.map((state) => state.cursorName),
      ].sort();

      return {
        status: 'NEVER_RUN',
        lastSuccessAt: null,
        ageSeconds: null,
        maxAgeSeconds: this.maxAgeSeconds,
        lagBlocks: null,
        maxLagBlocks: this.maxLagBlocks,
        ingestedThroughBlockNumber,
        stableBlockNumber,
        consecutiveFailureCount,
        lastBlockedReason,
        isCatchingUp,
        blockedReasons: [
          `Treasury ingestion has never completed a run for ${namedCursors.join(', ')}; chain evidence coverage is unproven.`,
          ...(lastBlockedReason ? [LAST_FAILED_ATTEMPT_MESSAGE] : []),
        ],
      };
    }

    const ageSeconds = Math.max(
      0,
      Math.floor((this.now().getTime() - lastSuccessAt.getTime()) / 1000),
    );
    const lagBlocks =
      stableBlockNumber !== null && ingestedThroughBlockNumber !== null
        ? Math.max(0, stableBlockNumber - ingestedThroughBlockNumber)
        : null;

    const blockedReasons: string[] = [];
    if (ageSeconds > this.maxAgeSeconds) {
      blockedReasons.push(
        `Treasury ingestion last completed ${ageSeconds}s ago, beyond the ${this.maxAgeSeconds}s freshness threshold.`,
      );
    }

    if (lagBlocks !== null && lagBlocks > this.maxLagBlocks) {
      blockedReasons.push(
        `Treasury ingestion is ${lagBlocks} block(s) behind the finalized head, beyond the ${this.maxLagBlocks}-block lag threshold.`,
      );
    }

    if (blockedReasons.length > 0 && lastBlockedReason) {
      // A failed run can persist raw database, indexer, or RPC text. Keep that
      // evidence for restricted diagnostics, but never project it into an API
      // response through readiness or payout eligibility.
      blockedReasons.push(LAST_FAILED_ATTEMPT_MESSAGE);
    }

    // A worker that is running but permanently capped is a different outage
    // from one that stopped, and an operator reading a red probe needs to know
    // which it is: one needs restarting, the other needs a bigger window.
    if (blockedReasons.length > 0 && lastPartialReason) {
      blockedReasons.push(`Last ingestion run did not catch up: ${lastPartialReason}`);
    }

    return {
      status: blockedReasons.length > 0 ? 'STALE' : 'FRESH',
      lastSuccessAt,
      ageSeconds,
      maxAgeSeconds: this.maxAgeSeconds,
      lagBlocks,
      maxLagBlocks: this.maxLagBlocks,
      ingestedThroughBlockNumber,
      stableBlockNumber,
      consecutiveFailureCount,
      lastBlockedReason,
      isCatchingUp,
      blockedReasons,
    };
  }

  private unknown(stableBlockNumber: number | null): IngestionFreshnessAssessment {
    return {
      status: 'UNKNOWN',
      lastSuccessAt: null,
      ageSeconds: null,
      maxAgeSeconds: this.maxAgeSeconds,
      lagBlocks: null,
      maxLagBlocks: this.maxLagBlocks,
      ingestedThroughBlockNumber: null,
      stableBlockNumber,
      consecutiveFailureCount: 0,
      lastBlockedReason: null,
      isCatchingUp: true,
      blockedReasons: [
        'Treasury ingestion freshness could not be determined because the ingestion state could not be read.',
      ],
    };
  }
}
