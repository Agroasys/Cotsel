/** SPDX-License-Identifier: Apache-2.0 */
import type { ChainCanonicalityState, LedgerChainReorgEvent } from '../core/chainCanonicality';

export type EligibilitySummary = {
  confirmationStage: string | null;
  latestBlockNumber: number | null;
  safeBlockNumber: number | null;
  finalizedBlockNumber: number | null;
  reconciliationStatus: string;
  reconciliationRunKey: string | null;
  reconciliationFreshness: 'FRESH' | 'STALE' | 'MISSING';
  reconciliationCompletedAt: string | null;
  staleRunningRunCount: number;
  canonicalityState: ChainCanonicalityState;
  canonicalityDepth: number | null;
  canonicalityStableBlockNumber: number | null;
  eligibleForPayout: boolean;
  eligibleForExport: boolean;
  blockedReasons: string[];
};

export function fallbackEligibility(): EligibilitySummary {
  return {
    confirmationStage: null,
    latestBlockNumber: null,
    safeBlockNumber: null,
    finalizedBlockNumber: null,
    reconciliationStatus: 'UNKNOWN',
    reconciliationRunKey: null,
    reconciliationFreshness: 'MISSING',
    reconciliationCompletedAt: null,
    staleRunningRunCount: 0,
    canonicalityState: 'UNVERIFIED',
    canonicalityDepth: null,
    canonicalityStableBlockNumber: null,
    eligibleForPayout: false,
    eligibleForExport: false,
    blockedReasons: ['Eligibility state unavailable'],
  };
}

export function serializeEligibility(
  eligibility:
    | EligibilitySummary
    | {
        confirmationStage: string | null;
        latestBlockNumber: number | null;
        safeBlockNumber: number | null;
        finalizedBlockNumber: number | null;
        reconciliationStatus: string;
        reconciliationRunKey: string | null;
        reconciliationFreshness: 'FRESH' | 'STALE' | 'MISSING';
        reconciliationCompletedAt: Date | null;
        staleRunningRunCount: number;
        canonicalityState: ChainCanonicalityState;
        canonicalityDepth: number | null;
        canonicalityStableBlockNumber: number | null;
        eligibleForPayout: boolean;
        eligibleForExport: boolean;
        blockedReasons: string[];
      },
): EligibilitySummary {
  return {
    confirmationStage: eligibility.confirmationStage,
    latestBlockNumber: eligibility.latestBlockNumber,
    safeBlockNumber: eligibility.safeBlockNumber,
    finalizedBlockNumber: eligibility.finalizedBlockNumber,
    reconciliationStatus: eligibility.reconciliationStatus,
    reconciliationRunKey: eligibility.reconciliationRunKey,
    reconciliationFreshness: eligibility.reconciliationFreshness,
    reconciliationCompletedAt:
      eligibility.reconciliationCompletedAt instanceof Date
        ? eligibility.reconciliationCompletedAt.toISOString()
        : eligibility.reconciliationCompletedAt,
    staleRunningRunCount: eligibility.staleRunningRunCount,
    canonicalityState: eligibility.canonicalityState,
    canonicalityDepth: eligibility.canonicalityDepth,
    canonicalityStableBlockNumber: eligibility.canonicalityStableBlockNumber,
    eligibleForPayout: eligibility.eligibleForPayout,
    eligibleForExport: eligibility.eligibleForExport,
    blockedReasons: eligibility.blockedReasons,
  };
}

export function serializeChainReorgEvent(event: LedgerChainReorgEvent): Record<string, unknown> {
  return {
    id: event.id,
    ledgerEntryId: event.ledger_entry_id,
    entryKey: event.entry_key,
    tradeId: event.trade_id,
    txHash: event.tx_hash,
    blockNumber: event.block_number,
    expectedBlockHash: event.expected_block_hash,
    observedBlockHash: event.observed_block_hash,
    observedBlockNumber: event.observed_block_number,
    observedLogIndex: event.observed_log_index,
    reorgDepth: event.reorg_depth,
    stableBlockNumber: event.stable_block_number,
    mismatchReason: event.mismatch_reason,
    detail: event.detail,
    detectedAt: event.detected_at.toISOString(),
  };
}

export function serializeReconciliationControlSummary(summary: {
  status: 'CLEAR' | 'BLOCKED' | 'STALE' | 'MISSING' | 'UNKNOWN';
  freshness: 'FRESH' | 'STALE' | 'MISSING';
  latestCompletedRunKey: string | null;
  latestCompletedRunAt: Date | null;
  latestCompletedRunAgeSeconds: number | null;
  coverageToBlock: number | null;
  coverageComplete: boolean | null;
  staleRunningRunCount: number;
  trackedTradeCount: number;
  clearTradeCount: number;
  blockedTradeCount: number;
  unknownTradeCount: number;
  driftBlockedTradeCount: number;
  blockedReasons: string[];
}) {
  return {
    status: summary.status,
    freshness: summary.freshness,
    latestCompletedRunKey: summary.latestCompletedRunKey,
    latestCompletedRunAt:
      summary.latestCompletedRunAt instanceof Date
        ? summary.latestCompletedRunAt.toISOString()
        : summary.latestCompletedRunAt,
    latestCompletedRunAgeSeconds: summary.latestCompletedRunAgeSeconds,
    // WP-4 H-25. The operator-facing summary names the exact block the accepted
    // run reached, not just how recent it was.
    coverageToBlock: summary.coverageToBlock,
    coverageComplete: summary.coverageComplete,
    staleRunningRunCount: summary.staleRunningRunCount,
    trackedTradeCount: summary.trackedTradeCount,
    clearTradeCount: summary.clearTradeCount,
    blockedTradeCount: summary.blockedTradeCount,
    unknownTradeCount: summary.unknownTradeCount,
    driftBlockedTradeCount: summary.driftBlockedTradeCount,
    blockedReasons: summary.blockedReasons,
  };
}
