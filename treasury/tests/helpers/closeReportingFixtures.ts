/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The records that a close report is built from.
 */
import type {
  AccountingPeriod,
  LedgerEntryAccountingProjection,
  SweepBatchWithPeriod,
  TreasuryClaimEvent,
} from '../../src/types';

export function makePeriod(overrides: Partial<AccountingPeriod> = {}): AccountingPeriod {
  return {
    id: 7,
    period_key: '2026-Q1',
    starts_at: new Date('2026-01-01T00:00:00.000Z'),
    ends_at: new Date('2026-03-31T23:59:59.000Z'),
    status: 'PENDING_CLOSE',
    created_by: 'user:treasury-preparer',
    close_reason: null,
    pending_close_at: new Date('2026-03-31T22:00:00.000Z'),
    closed_at: null,
    closed_by: null,
    metadata: {},
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-03-31T22:00:00.000Z'),
    ...overrides,
  };
}

export function makeEntry(
  overrides: Partial<LedgerEntryAccountingProjection> = {},
): LedgerEntryAccountingProjection {
  return {
    ledger_entry_id: 501,
    trade_id: 'trade-501',
    component_type: 'PLATFORM_FEE',
    amount_raw: '100',
    allocated_amount_raw: null,
    allocated_at: null,
    earned_at: new Date('2026-03-15T10:00:00.000Z'),
    payout_state: 'PENDING_REVIEW',
    accounting_period_id: 7,
    accounting_period_key: '2026-Q1',
    accounting_period_status: 'PENDING_CLOSE',
    sweep_batch_id: null,
    sweep_batch_status: null,
    allocation_status: null,
    matched_sweep_tx_hash: null,
    matched_sweep_block_number: null,
    matched_swept_at: null,
    matched_treasury_identity: null,
    matched_payout_receiver: null,
    matched_claim_amount_raw: null,
    partner_handoff_id: null,
    partner_name: null,
    partner_reference: null,
    partner_handoff_status: null,
    partner_submitted_at: null,
    partner_acknowledged_at: null,
    partner_completed_at: null,
    partner_failed_at: null,
    partner_verified_at: null,
    latest_fiat_deposit_ramp_reference: null,
    latest_fiat_deposit_state: null,
    latest_fiat_deposit_failure_class: null,
    latest_fiat_deposit_observed_at: null,
    latest_bank_reference: null,
    latest_bank_payout_state: null,
    latest_bank_failure_code: null,
    latest_bank_confirmed_at: null,
    revenue_realization_status: null,
    realized_at: null,
    accounting_state: 'HELD',
    accounting_state_reason: 'Fee is earned and still held in treasury',
    ...overrides,
  };
}

export function makeBatch(overrides: Partial<SweepBatchWithPeriod> = {}): SweepBatchWithPeriod {
  return {
    id: 11,
    batch_key: 'batch-q1-001',
    accounting_period_id: 7,
    accounting_period_key: '2026-Q1',
    accounting_period_status: 'PENDING_CLOSE',
    asset_symbol: 'USDC',
    status: 'CLOSED',
    expected_total_raw: '100',
    payout_receiver_address: '0xpayout',
    approval_requested_at: new Date('2026-03-20T12:00:00.000Z'),
    approval_requested_by: 'user:treasury-preparer',
    approved_at: new Date('2026-03-21T12:00:00.000Z'),
    approved_by: 'user:treasury-approver',
    matched_sweep_tx_hash: '0xclaim',
    matched_sweep_block_number: '101',
    matched_swept_at: new Date('2026-03-22T12:00:00.000Z'),
    exact_execution_authorized_at: null,
    order_v2_reference: null,
    executed_by: 'user:treasury-executor',
    closed_at: new Date('2026-03-23T12:00:00.000Z'),
    closed_by: 'user:treasury-closer',
    created_by: 'user:treasury-preparer',
    metadata: {},
    created_at: new Date('2026-03-20T10:00:00.000Z'),
    updated_at: new Date('2026-03-23T12:00:00.000Z'),
    ...overrides,
  };
}

export function makeClaim(overrides: Partial<TreasuryClaimEvent> = {}): TreasuryClaimEvent {
  return {
    id: 9,
    source_event_id: 'claim-9',
    matched_sweep_batch_id: 11,
    tx_hash: '0xclaim',
    block_number: 101,
    observed_at: new Date('2026-03-22T12:00:00.000Z'),
    treasury_identity: '0xtreasury',
    payout_receiver: '0xpayout',
    amount_raw: '100',
    triggered_by: '0xoperator',
    created_at: new Date('2026-03-22T12:00:00.000Z'),
    ...overrides,
  };
}
