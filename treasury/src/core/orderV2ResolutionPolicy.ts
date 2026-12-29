/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * What may be proposed about an order escrow V2 fee event. There is no way to declare one reconciled.
 */
import type { TreasuryFinalizedEvidence } from './finalizedTransaction';
import type { OrderV2FeeComponent } from './orderV2Fees';

export const ORDER_V2_RESOLUTION_ACTIONS = [
  /** Book the fee by its signed agreement, read from the chain again. */
  'RESTORE',
  /** Book the fee by a division that Finance decided, because no signed rule gives one. */
  'ADJUST',
  /** Take entries back that no batch and no payout partner has. The fee is then quarantined. */
  'REVERSE',
  /** Accept that the same signed withdrawal of an executed batch is now in another block. */
  'REBIND_SWEEP',
  /** Record a finding. It clears nothing. */
  'ESCALATE',
  /** Record that the fee stays quarantined. It clears nothing. */
  'KEEP_QUARANTINE',
] as const;
export type OrderV2ResolutionAction = (typeof ORDER_V2_RESOLUTION_ACTIONS)[number];

/** The first three hold the order or withdrawal for custody and security. */
export const ORDER_V2_RESOLUTION_FINDINGS = [
  'UNAUTHORIZED_WITHDRAWAL',
  'COMPROMISED_AUTHORITY',
  'UNCERTAIN_SIGNING',
  'UNKNOWN_WITHDRAWAL',
  'WRONGLY_ATTRIBUTED',
  'APPROVED_RECOVERY',
  'OTHER',
] as const;
export type OrderV2ResolutionFinding = (typeof ORDER_V2_RESOLUTION_FINDINGS)[number];

export type OrderV2FeeStanding = 'BOOKED' | 'QUARANTINED' | 'MATCHED' | 'UNMATCHED' | 'ORPHANED';
export type SweepEvidence = TreasuryFinalizedEvidence;

export interface OrderV2FeeEventRecord {
  id: number;
  chain_id: string;
  escrow_address: string;
  event_name: string;
  order_key: string | null;
  sweep_batch_reference: string | null;
  sweep_receiver: string | null;
  amount_raw: string;
  disposition: 'BOOKED' | 'QUARANTINED' | 'SWEPT';
  quarantine_reason: string | null;
  tx_hash: string;
  log_index: number;
  log_identity_hash: string;
  block_number: number;
  block_hash: string;
  occurred_at: Date;
  orphaned_at: Date | null;
  standing: OrderV2FeeStanding;
  held: boolean;
}

export interface OrderV2Resolution {
  id: number;
  order_v2_fee_event_id: number;
  action: OrderV2ResolutionAction;
  finding: OrderV2ResolutionFinding | null;
  components: OrderV2FeeComponent[] | null;
  sweep_evidence: SweepEvidence | null;
  /** The entries that a REVERSE is about. */
  entry_ids: number[] | null;
  reason: string;
  evidence_reference: string;
  proposed_by: string;
  created_at: Date;
  decision: 'APPROVED' | 'REJECTED' | null;
  decided_by: string | null;
  note: string | null;
  decided_at: Date | null;
}

const NEEDED_STANDING: Partial<Record<OrderV2ResolutionAction, OrderV2FeeStanding>> = {
  RESTORE: 'QUARANTINED',
  ADJUST: 'QUARANTINED',
  KEEP_QUARANTINE: 'QUARANTINED',
  REVERSE: 'BOOKED',
  REBIND_SWEEP: 'UNMATCHED',
};

/** Null when the resolution fits where the event stands now. Otherwise the reason that it does not. */
export function allowsResolution(
  event: Pick<OrderV2FeeEventRecord, 'standing' | 'held'>,
  { action }: { action: OrderV2ResolutionAction },
): string | null {
  const needed = NEEDED_STANDING[action];
  if (needed && event.standing !== needed)
    return `${action} needs an event that is ${needed}; this one is ${event.standing}`;
  if (event.held && action !== 'ESCALATE' && action !== 'KEEP_QUARANTINE')
    return 'This order or withdrawal is held for custody and security, so its books cannot change';
  return null;
}
