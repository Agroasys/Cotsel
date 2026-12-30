/** SPDX-License-Identifier: Apache-2.0 */
import type { ReconciliationGateStatus } from '../types';

export interface TradeReconciliationGate {
  tradeId: string;
  status: ReconciliationGateStatus;
  runKey: string | null;
  driftCount: number;
  freshness: 'FRESH' | 'STALE' | 'MISSING';
  completedAt: Date | null;
  staleRunningRunCount: number;
  /**
   * WP-4 H-25. The chain watermark the accepted run actually reached. A run is
   * evidence about the range it covered and nothing else, so a caller has to be
   * able to ask whether its own block is inside that range -- a fresh, drift-free
   * run that stopped short of an entry says nothing about that entry.
   */
  coverageFromBlock: number | null;
  coverageToBlock: number | null;
  /** False or null means the run published a truncated or unproven range. */
  coverageComplete: boolean | null;
  blockedReasons: string[];
  /** Order escrow V2 only: the escrow this verdict is about. An order key alone does not name it. */
  escrowAddress?: string;
}

export interface ReconciliationRunAnchor {
  runKey: string;
  completedAt: Date;
  coverageFromBlock: number | null;
  coverageToBlock: number;
  coverageComplete: true;
  staleRunningRunCount: number;
  evidenceVersion?: 1;
}

export interface ReconciliationControlSummary {
  status: 'CLEAR' | 'BLOCKED' | 'STALE' | 'MISSING' | 'UNKNOWN';
  freshness: 'FRESH' | 'STALE' | 'MISSING';
  latestCompletedRunKey: string | null;
  latestCompletedRunAt: Date | null;
  latestCompletedRunAgeSeconds: number | null;
  /** WP-4 H-25: the exact chain watermark the accepted run reached. */
  coverageToBlock: number | null;
  coverageComplete: boolean | null;
  staleRunningRunCount: number;
  trackedTradeCount: number;
  clearTradeCount: number;
  blockedTradeCount: number;
  unknownTradeCount: number;
  driftBlockedTradeCount: number;
  blockedReasons: string[];
}
