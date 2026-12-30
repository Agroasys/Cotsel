import { CallerSafeError } from '@agroasys/shared-http';
import { PayoutState } from '../types';

const ALLOWED_TRANSITIONS: Record<PayoutState, PayoutState[]> = {
  PENDING_REVIEW: ['READY_FOR_EXTERNAL_HANDOFF', 'CANCELLED'],
  READY_FOR_EXTERNAL_HANDOFF: ['AWAITING_EXTERNAL_CONFIRMATION', 'CANCELLED'],
  AWAITING_EXTERNAL_CONFIRMATION: ['EXTERNAL_EXECUTION_CONFIRMED', 'CANCELLED'],
  EXTERNAL_EXECUTION_CONFIRMED: [],
  CANCELLED: [],
};

export function assertValidTransition(current: PayoutState, next: PayoutState): void {
  if (!ALLOWED_TRANSITIONS[current].includes(next)) {
    throw new CallerSafeError(`Invalid payout state transition: ${current} -> ${next}`);
  }
}

/**
 * The non-throwing form. Orphan revocation has to decide whether a lifecycle
 * can still record a cancellation without making a legal transition check into
 * control flow by exception.
 */
export function canTransition(current: PayoutState | null, next: PayoutState): boolean {
  return current !== null && ALLOWED_TRANSITIONS[current].includes(next);
}

/** A fee of order escrow V2 is paid out only by a release that knows version 2. */
export const ORDER_V2_NOT_SERVICED =
  'Entry belongs to order escrow V2, which this release does not service.';
