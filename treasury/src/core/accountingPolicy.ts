import { CallerSafeError } from '@agroasys/shared-http';
import {
  AccountingPeriodStatus,
  BankPayoutState,
  PartnerHandoffStatus,
  RevenueRealizationStatus,
  SweepBatchStatus,
} from '../types';

const ACCOUNTING_PERIOD_TRANSITIONS: Record<AccountingPeriodStatus, AccountingPeriodStatus[]> = {
  OPEN: ['PENDING_CLOSE'],
  PENDING_CLOSE: ['OPEN', 'CLOSED'],
  CLOSED: [],
};

const SWEEP_BATCH_TRANSITIONS: Record<SweepBatchStatus, SweepBatchStatus[]> = {
  DRAFT: ['PENDING_APPROVAL', 'VOID'],
  PENDING_APPROVAL: ['DRAFT', 'APPROVED', 'VOID'],
  APPROVED: ['EXECUTED', 'VOID'],
  EXECUTED: ['HANDED_OFF', 'CLOSED'],
  HANDED_OFF: ['CLOSED'],
  CLOSED: [],
  VOID: [],
};

export function assertAccountingPeriodTransition(
  current: AccountingPeriodStatus,
  next: AccountingPeriodStatus,
): void {
  if (!ACCOUNTING_PERIOD_TRANSITIONS[current].includes(next)) {
    throw new CallerSafeError(`Invalid accounting period transition: ${current} -> ${next}`);
  }
}

export function assertSweepBatchTransition(
  current: SweepBatchStatus,
  next: SweepBatchStatus,
): void {
  if (!SWEEP_BATCH_TRANSITIONS[current].includes(next)) {
    throw new CallerSafeError(`Invalid sweep batch transition: ${current} -> ${next}`);
  }
}

export function assertBatchAllocationAllowed(params: {
  periodStatus: AccountingPeriodStatus;
  batchStatus: SweepBatchStatus;
}): void {
  if (params.periodStatus !== 'OPEN') {
    throw new CallerSafeError(
      `Sweep allocation requires an OPEN accounting period; received ${params.periodStatus}`,
    );
  }

  if (params.batchStatus !== 'DRAFT') {
    throw new CallerSafeError(
      `Sweep allocation requires a DRAFT batch; received ${params.batchStatus}`,
    );
  }
}

export function assertBatchExecutionMatchable(params: {
  batchStatus: SweepBatchStatus;
  payoutReceiverAddress: string | null;
  assetSymbol: string;
  expectedTotalRaw: string;
  allocatedTotalRaw: string;
  observedTxHash: string;
  observedPayoutReceiver: string;
  observedAmountRaw: string;
  verificationOnly?: boolean;
}): void {
  if (
    params.batchStatus !== 'APPROVED' &&
    !(
      params.verificationOnly === true &&
      ['EXECUTED', 'HANDED_OFF', 'CLOSED'].includes(params.batchStatus)
    )
  ) {
    throw new CallerSafeError(
      `Matched sweep execution requires batch status APPROVED; received ${params.batchStatus}`,
    );
  }

  if (!params.payoutReceiverAddress) {
    throw new CallerSafeError(
      'Matched sweep execution requires a recorded payout receiver address',
    );
  }

  if (params.assetSymbol.trim().toUpperCase() !== 'USDC') {
    throw new CallerSafeError(
      `Matched sweep execution only supports the escrow USDC asset; received ${params.assetSymbol}`,
    );
  }

  if (params.expectedTotalRaw !== params.allocatedTotalRaw) {
    throw new CallerSafeError('Sweep batch expected total does not match allocated amount total');
  }

  if (params.observedAmountRaw !== params.allocatedTotalRaw) {
    throw new CallerSafeError(
      'Observed treasury claim amount does not match allocated amount total',
    );
  }

  if (
    params.observedPayoutReceiver.trim().toLowerCase() !==
    params.payoutReceiverAddress.trim().toLowerCase()
  ) {
    throw new CallerSafeError(
      'Observed treasury claim destination does not match the batch payout receiver',
    );
  }

  if (!params.observedTxHash.trim()) {
    throw new CallerSafeError(
      'Matched sweep execution requires an observed treasury claim tx hash',
    );
  }
}

export type TransitionActorRole = 'MAKER' | 'CHECKER' | 'EXECUTOR' | 'CLOSER';

export interface TransitionActorRecord {
  actor: string;
  actor_role: TransitionActorRole;
}

/**
 * Only the transitions that carry a separation-of-duty role are attributed.
 * Sending a batch back to DRAFT, voiding it, or reopening a period changes
 * state without granting anything, and the role that matters is re-recorded on
 * the next transition that does.
 */
const SWEEP_BATCH_ACTOR_ROLES: Partial<Record<SweepBatchStatus, TransitionActorRole>> = {
  PENDING_APPROVAL: 'MAKER',
  APPROVED: 'CHECKER',
  EXECUTED: 'EXECUTOR',
  HANDED_OFF: 'EXECUTOR',
  CLOSED: 'CLOSER',
};

const ACCOUNTING_PERIOD_ACTOR_ROLES: Partial<Record<AccountingPeriodStatus, TransitionActorRole>> =
  {
    PENDING_CLOSE: 'MAKER',
    CLOSED: 'CHECKER',
  };

export function sweepBatchActorRole(status: SweepBatchStatus): TransitionActorRole | null {
  return SWEEP_BATCH_ACTOR_ROLES[status] ?? null;
}

export function accountingPeriodActorRole(
  status: AccountingPeriodStatus,
): TransitionActorRole | null {
  return ACCOUNTING_PERIOD_ACTOR_ROLES[status] ?? null;
}

function actorIdentity(actor: string): string {
  const delegated = /^service:[^:]+::(.+)$/.exec(actor);
  // Older Gateway rows append a wallet, an email, or both to the stable subject.
  return (delegated?.[1] ?? actor)
    .replace(/\|[^|\s]+@[^|\s]+$/, '')
    .replace(/\|0x[0-9a-f]{40}$/i, '');
}

export function isSameActor(left: string | null, right: string): boolean {
  return left !== null && actorIdentity(left) === actorIdentity(right);
}

function heldRoles(chain: TransitionActorRecord[], actor: string): Set<TransitionActorRole> {
  const roles = new Set<TransitionActorRole>();

  for (const record of chain) {
    if (isSameActor(record.actor, actor)) {
      roles.add(record.actor_role);
    }
  }

  return roles;
}

/**
 * Separation of duty is decided against the whole recorded chain, not the
 * latest `*_by` column. A batch that returns to DRAFT and is re-prepared by a
 * second maker still remembers the first, so an earlier maker cannot come back
 * as the approver once someone else has taken their column over.
 */
export function assertSweepBatchRoleSeparation(params: {
  nextStatus: SweepBatchStatus;
  actor: string;
  createdBy: string;
  approvalRequestedBy: string | null;
  approvedBy: string | null;
  executedBy: string | null;
  transitionChain?: TransitionActorRecord[];
}): void {
  const held = heldRoles(params.transitionChain ?? [], params.actor);

  if (
    params.nextStatus === 'APPROVED' &&
    ([params.createdBy, params.approvalRequestedBy].some((actor) =>
      isSameActor(actor, params.actor),
    ) ||
      held.has('MAKER'))
  ) {
    throw new CallerSafeError('Sweep batch approval requires a different actor than preparation');
  }

  if (
    params.nextStatus === 'EXECUTED' &&
    (isSameActor(params.approvedBy, params.actor) || held.has('CHECKER'))
  ) {
    throw new CallerSafeError('Sweep batch execution requires a different actor than approval');
  }

  if (
    params.nextStatus === 'CLOSED' &&
    ([params.approvedBy, params.executedBy].some((actor) => isSameActor(actor, params.actor)) ||
      held.has('CHECKER') ||
      held.has('EXECUTOR'))
  ) {
    throw new CallerSafeError(
      'Sweep batch close requires a different actor than approval or execution',
    );
  }
}

/** Whoever prepared a batch cannot take it back alone. */
export function assertSweepBatchVoidSeparation(
  batch: { created_by: string; approval_requested_by: string | null },
  transitionChain: TransitionActorRecord[],
  actor: string,
): void {
  if (
    [batch.created_by, batch.approval_requested_by].some((maker) => isSameActor(maker, actor)) ||
    heldRoles(transitionChain, actor).has('MAKER')
  )
    throw new CallerSafeError('Voiding a sweep batch requires a different actor than preparation');
}

/**
 * Closing an accounting period freezes a financial result, so it carries the
 * same two-person rule the sweep batches already had: whoever asked for the
 * close cannot also grant it.
 */
export function assertAccountingPeriodRoleSeparation(params: {
  nextStatus: AccountingPeriodStatus;
  actor: string;
  createdBy: string;
  transitionChain?: TransitionActorRecord[];
}): void {
  if (params.nextStatus !== 'CLOSED') {
    return;
  }

  const held = heldRoles(params.transitionChain ?? [], params.actor);

  if (held.has('MAKER') || isSameActor(params.createdBy, params.actor)) {
    throw new CallerSafeError(
      'Accounting period close requires a different actor than the close request or period creation',
    );
  }
}

/**
 * WP-4 H-25. A reconciliation run is evidence about the block range it covered.
 * Realization therefore needs the run's watermark, not just its verdict: a
 * fresh, drift-free run that stopped below this entry says nothing about it.
 */
export interface RealizationReconciliationBinding {
  runKey: string;
  coverageToBlock: number;
  entryBlockNumber: number;
}

export function assertRealizationAllowed(params: {
  batchStatus: SweepBatchStatus | null;
  partnerHandoffStatus: PartnerHandoffStatus | null;
  bankPayoutState: BankPayoutState | null;
  revenueRealizationStatus: RevenueRealizationStatus | null;
  reconciliationBinding: RealizationReconciliationBinding | null;
}): void {
  if (!params.batchStatus || !['HANDED_OFF', 'CLOSED'].includes(params.batchStatus)) {
    throw new CallerSafeError('Revenue realization requires a handed-off or closed sweep batch');
  }

  if (params.partnerHandoffStatus !== 'COMPLETED') {
    throw new CallerSafeError('Revenue realization requires completed external handoff evidence');
  }

  if (params.bankPayoutState !== 'CONFIRMED') {
    throw new CallerSafeError('Revenue realization requires confirmed bank settlement evidence');
  }

  if (params.revenueRealizationStatus === 'REALIZED') {
    throw new CallerSafeError('Ledger entry is already realized');
  }

  if (params.revenueRealizationStatus === 'REVERSED') {
    throw new CallerSafeError(
      'Ledger entry has a reversed realization and needs controlled remediation',
    );
  }

  if (!params.reconciliationBinding) {
    throw new CallerSafeError(
      'Revenue realization requires an accepted reconciliation run bound to the entry block',
    );
  }

  if (
    params.reconciliationBinding.entryBlockNumber > params.reconciliationBinding.coverageToBlock
  ) {
    throw new CallerSafeError(
      `Revenue realization requires reconciliation coverage through block ${params.reconciliationBinding.entryBlockNumber}; run ${params.reconciliationBinding.runKey} reached only ${params.reconciliationBinding.coverageToBlock}`,
    );
  }
}
