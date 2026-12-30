/** SPDX-License-Identifier: Apache-2.0 */
import type { LedgerEntryAccountingProjection, TreasuryCloseIssue } from '../types';
import type { TradeReconciliationGate } from './reconciliationGateTypes';

export function dedupeIssues(issues: TreasuryCloseIssue[]): TreasuryCloseIssue[] {
  const byKey = new Map<string, TreasuryCloseIssue>();
  for (const issue of issues) {
    const key = [
      issue.code,
      issue.trade_id ?? '',
      issue.sweep_batch_id ?? '',
      issue.ledger_entry_id ?? '',
    ].join('|');
    if (!byKey.has(key)) {
      byKey.set(key, issue);
    }
  }
  return [...byKey.values()];
}

export function buildEntryIssues(entry: LedgerEntryAccountingProjection): TreasuryCloseIssue[] {
  const issues: TreasuryCloseIssue[] = [];

  if (entry.accounting_state === 'EXCEPTION') {
    issues.push({
      code: 'ENTRY_EXCEPTION_STATE',
      severity: 'BLOCKING',
      owner: 'TREASURY',
      message: entry.accounting_state_reason,
      trade_id: entry.trade_id,
      sweep_batch_id: entry.sweep_batch_id,
      ledger_entry_id: entry.ledger_entry_id,
      details: {
        accountingState: entry.accounting_state,
        accountingStateReason: entry.accounting_state_reason,
      },
    });
  }

  if (entry.allocated_amount_raw !== null && entry.allocated_amount_raw !== entry.amount_raw) {
    issues.push({
      code: 'ALLOCATED_AMOUNT_DIFFERS_FROM_SOURCE',
      severity: 'WARNING',
      owner: 'FINANCE',
      message: 'Allocated amount differs from the source ledger amount',
      trade_id: entry.trade_id,
      sweep_batch_id: entry.sweep_batch_id,
      ledger_entry_id: entry.ledger_entry_id,
      details: {
        sourceAmountRaw: entry.amount_raw,
        allocatedAmountRaw: entry.allocated_amount_raw,
      },
    });
  }

  return issues;
}

export function buildReconciliationIssues(
  assessments: Map<string, TradeReconciliationGate>,
): TreasuryCloseIssue[] {
  const issues: TreasuryCloseIssue[] = [];

  for (const [tradeId, assessment] of assessments.entries()) {
    if (assessment.status === 'CLEAR') {
      continue;
    }

    issues.push({
      code: `RECONCILIATION_${assessment.status}`,
      severity: 'BLOCKING',
      owner: 'RECONCILIATION',
      message:
        assessment.blockedReasons.join('; ') ||
        'Trade is not reconciliation-clear for treasury close',
      trade_id: tradeId,
      sweep_batch_id: null,
      ledger_entry_id: null,
      details: {
        reconciliationStatus: assessment.status,
        runKey: assessment.runKey,
        freshness: assessment.freshness,
        blockedReasons: assessment.blockedReasons,
        driftCount: assessment.driftCount,
      },
    });
  }

  return issues;
}

export function periodIssue(
  code: string,
  owner: TreasuryCloseIssue['owner'],
  message: string,
  details: Record<string, unknown> = {},
  tradeId: string | null = null,
): TreasuryCloseIssue {
  return {
    code,
    severity: 'BLOCKING',
    owner,
    message,
    trade_id: tradeId,
    sweep_batch_id: null,
    ledger_entry_id: null,
    details,
  };
}
