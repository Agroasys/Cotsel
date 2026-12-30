import type {
  AccountingPeriod,
  BankPayoutState,
  PartnerHandoff,
  PartnerHandoffStatus,
  RevenueRealizationStatus,
  SweepBatchWithPeriod,
  TreasuryAccountingState,
  TreasuryClaimEvent,
  TreasuryComponent,
} from './domain';

export type TreasuryCloseIssueSeverity = 'BLOCKING' | 'WARNING';
export type TreasuryCloseIssueOwner = 'TREASURY' | 'FINANCE' | 'RECONCILIATION' | 'OPS';

export interface TreasuryCloseIssue {
  code: string;
  severity: TreasuryCloseIssueSeverity;
  owner: TreasuryCloseIssueOwner;
  message: string;
  trade_id: string | null;
  sweep_batch_id: number | null;
  ledger_entry_id: number | null;
  details: Record<string, unknown>;
}

export interface TreasuryPeriodRollforwardReport {
  period: AccountingPeriod;
  generated_at: string;
  opening_held_raw: string;
  new_accruals_raw: string;
  allocated_to_batches_raw: string;
  swept_onchain_raw: string;
  handed_off_raw: string;
  realized_raw: string;
  ending_held_raw: string;
  unresolved_exception_raw: string;
  blocking_issue_count: number;
  warning_issue_count: number;
  blocking_issues: TreasuryCloseIssue[];
  warning_issues: TreasuryCloseIssue[];
}

/** Where Treasury stood with order escrow V2 before the evidence of a close was read. */
export interface OrderV2EvidenceMarks {
  next_block: number;
  /** Fees and withdrawals of the period or earlier, with those that left the chain. */
  events: number;
  orphaned_events: number;
  /** Decided resolutions of those events. */
  decisions: number;
}

/** Fees that the order escrow V2 owes Treasury: opening + accruals - reversals - withdrawals = closing. */
export interface OrderV2Liability {
  opening_raw: string;
  accruals_raw: string;
  reversals_raw: string;
  withdrawals_raw: string;
  closing_raw: string;
}

export interface TreasuryBatchTraceEntry {
  ledger_entry_id: number;
  trade_id: string;
  component_type: TreasuryComponent;
  source_amount_raw: string;
  allocated_amount_raw: string | null;
  earned_at: string;
  accounting_state: TreasuryAccountingState;
  accounting_state_reason: string;
  matched_sweep_tx_hash: string | null;
  matched_swept_at: string | null;
  partner_reference: string | null;
  partner_handoff_status: PartnerHandoffStatus | null;
  latest_bank_reference: string | null;
  latest_bank_payout_state: BankPayoutState | null;
  latest_bank_confirmed_at: string | null;
  revenue_realization_status: RevenueRealizationStatus | null;
  realized_at: string | null;
}

export interface TreasuryBatchTraceReport {
  batch: SweepBatchWithPeriod;
  claim_event: TreasuryClaimEvent | null;
  partner_handoff: PartnerHandoff | null;
  totals: {
    expected_total_raw: string;
    allocated_total_raw: string;
    entry_count: number;
  };
  entries: TreasuryBatchTraceEntry[];
  blocking_issues: TreasuryCloseIssue[];
  warning_issues: TreasuryCloseIssue[];
}

export interface TreasuryAccountingPeriodClosePacket {
  /** The settlement versions that this packet covers. Only a packet with every version closes the period. */
  scopes: Array<'V1' | 'V2'>;
  period: AccountingPeriod;
  generated_at: string;
  ready_for_close: boolean;
  rollforward: TreasuryPeriodRollforwardReport;
  /** Null when the packet leaves order escrow V2 out. */
  order_v2_liability: OrderV2Liability | null;
  /** The close is refused when one of these changed since. Null when the packet leaves order escrow V2 out. */
  order_v2_marks: OrderV2EvidenceMarks | null;
  reconciliation: {
    status: 'CLEAR' | 'BLOCKED' | 'STALE' | 'MISSING' | 'UNKNOWN';
    freshness: 'FRESH' | 'STALE' | 'MISSING';
    latest_completed_run_key: string | null;
    latest_completed_run_at: string | null;
    stale_running_run_count: number;
    blocked_reasons: string[];
  };
  batches: TreasuryBatchTraceReport[];
  blocking_issues: TreasuryCloseIssue[];
  warning_issues: TreasuryCloseIssue[];
}
