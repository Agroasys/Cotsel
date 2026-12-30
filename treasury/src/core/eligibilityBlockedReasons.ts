/** SPDX-License-Identifier: Apache-2.0 */
import { isTreasuryConfirmationStage, type SettlementConfirmationState } from '@agroasys/sdk';
import type { LedgerEntryForExport } from '../database/queries/ledger';
import type { PayoutState, TreasuryEntryEligibility } from '../types';
import type { TradeReconciliationGate } from './reconciliationGateTypes';

export function buildBlockedReasons(input: {
  latestState: PayoutState | null;
  confirmationState: SettlementConfirmationState | null;
  reconciliationStatus: TreasuryEntryEligibility['reconciliationStatus'];
  confirmationFailureReason: string | null;
  reconciliationBlockedReasons: string[];
  bankConfirmationState: 'PENDING' | 'CONFIRMED' | 'REJECTED' | null;
  canonicalityBlockedReason: string | null;
  ingestionBlockedReasons: string[];
  reconciliationCoverageBlockedReason: string | null;
  resolutionBlockedReasons: string[];
}): string[] {
  const reasons: string[] = [...input.resolutionBlockedReasons];

  // WP-4 B-09 / FAIL-10. This is a property of the entry's scope, not of the
  // entry: stale ingestion does not make any one entry wrong, it makes the
  // absence of a *later* entry meaningless. Every entry therefore carries the
  // reason, so a blocked export names the outage rather than looking like a set
  // of individually unlucky rows.
  reasons.push(...input.ingestionBlockedReasons);

  if (input.confirmationFailureReason) {
    reasons.push(input.confirmationFailureReason);
  } else if (
    !input.confirmationState ||
    !isTreasuryConfirmationStage(input.confirmationState.stage)
  ) {
    reasons.push(
      `Entry has not reached Base finalized stage${input.confirmationState ? ` (current stage: ${input.confirmationState.stage})` : ''}`,
    );
  }

  // Depth alone never clears an entry, so the canonicality reason is kept
  // separate from the confirmation stage above it. Reaching the finalized head
  // says the entry is old enough; only this says it is still on the chain.
  if (input.canonicalityBlockedReason) {
    reasons.push(input.canonicalityBlockedReason);
  }

  if (input.reconciliationStatus !== 'CLEAR') {
    reasons.push(...input.reconciliationBlockedReasons);
  }

  // WP-4 H-25. Kept separate from the status above: a run can be accepted,
  // fresh and drift-free and still be evidence about a range that stops below
  // this entry. "The run was clean" and "the run reached here" are different
  // claims, and only the second one clears this entry.
  if (input.reconciliationCoverageBlockedReason) {
    reasons.push(input.reconciliationCoverageBlockedReason);
  }

  if (
    input.latestState === 'EXTERNAL_EXECUTION_CONFIRMED' &&
    input.bankConfirmationState !== 'CONFIRMED'
  ) {
    reasons.push('Confirmed external execution evidence is required before completion export.');
  }

  return Array.from(new Set(reasons));
}

/**
 * WP-4 H-25. The run's watermark is compared against the entry's own block, not
 * against the head: what matters is whether the reconciliation actually reached
 * the evidence being paid out on.
 */
export function resolveCoverageBlockedReason(
  { block_number: entryBlockNumber, log_address: emitter }: LedgerEntryForExport,
  gate: TradeReconciliationGate,
): string | null {
  if (gate.escrowAddress && emitter?.toLowerCase() !== gate.escrowAddress) {
    return `Entry was not emitted by the reconciled escrow ${gate.escrowAddress}.`;
  }

  if (gate.coverageToBlock === null) {
    return 'Reconciliation run has no chain coverage watermark, so it cannot be bound to this entry.';
  }

  if (entryBlockNumber > gate.coverageToBlock) {
    return `Entry block ${entryBlockNumber} is beyond reconciliation run ${gate.runKey ?? 'unknown'} coverage watermark ${gate.coverageToBlock}.`;
  }

  return null;
}
