import { HttpError } from '@agroasys/shared-http';
import { TriggerStatus, type Trigger } from '../types/trigger';
import { getErrorMessage, TradeContainedError, ValidationError } from '../utils/errors';
import { Logger } from '../utils/logger';

/**
 * A re-drive targets the latest trigger of its action. Without this check, a repeated
 * request would re-drive the replacement that the first request created.
 */
export function assertAwaitingRedrive(
  latest: Trigger | null,
  expectedIdempotencyKey: string,
): void {
  if (
    latest?.idempotency_key !== expectedIdempotencyKey ||
    latest.status !== TriggerStatus.EXHAUSTED_NEEDS_REDRIVE ||
    latest.dispatch_started_at
  ) {
    throw new HttpError(
      409,
      'ReviewedTriggerChanged',
      'The reviewed trigger is no longer waiting for a re-drive',
    );
  }
}

export const signerBusy = () =>
  new HttpError(
    409,
    'SignerBusy',
    'The Oracle signer still handles an earlier command or transaction. This trigger did not change. Try again after that transaction is final.',
  );

/** A failure here comes before anything is stored or sent, so the caller must learn exactly that. */
export async function beforeStart<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    if (error instanceof HttpError || error instanceof ValidationError) throw error;
    if (error instanceof TradeContainedError)
      throw new HttpError(409, 'TradeContained', error.message);
    Logger.error('Oracle command check failed before the command started', {
      error: getErrorMessage(error),
    });
    throw new HttpError(
      503,
      'NotStarted',
      'A required check is unavailable. This trigger did not change and nothing was sent.',
    );
  }
}
