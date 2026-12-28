import type { Notifier } from '@agroasys/notifications';
import { triggerFinality } from './trigger-finality';
import { storedFailureMessage } from '../utils/errors';
import { TriggerStatus, type Trigger } from '../types/trigger';
import type { TriggerResponse } from './trigger-manager-types';

export function isActionAlreadyCompleted(trigger: Pick<Trigger, 'status'>): boolean {
  return trigger.status === TriggerStatus.CONFIRMED || trigger.status === TriggerStatus.SUBMITTED;
}

export function buildExistingTriggerResponse(trigger: Trigger, actionKey: string): TriggerResponse {
  if (isActionAlreadyCompleted(trigger)) {
    return {
      idempotencyKey: trigger.idempotency_key,
      actionKey,
      requestId: trigger.request_id,
      status: trigger.status,
      txHash: trigger.tx_hash || undefined,
      blockNumber: trigger.block_number ? Number(trigger.block_number) : undefined,
      idempotent: true,
      message: 'Trigger already executed for this request (idempotent)',
      finality: triggerFinality(trigger),
    };
  }

  if (trigger.status === TriggerStatus.TERMINAL_FAILURE) {
    return {
      idempotencyKey: trigger.idempotency_key,
      actionKey,
      requestId: trigger.request_id,
      status: trigger.status,
      idempotent: false,
      message: storedFailureMessage(trigger.error_type),
    };
  }

  if (trigger.status === TriggerStatus.EXHAUSTED_NEEDS_REDRIVE) {
    return {
      idempotencyKey: trigger.idempotency_key,
      actionKey,
      requestId: trigger.request_id,
      status: trigger.status,
      idempotent: false,
      message:
        'Trigger exhausted retries. Use re-drive endpoint to retry with on-chain verification.',
    };
  }

  return {
    idempotencyKey: trigger.idempotency_key,
    actionKey,
    requestId: trigger.request_id,
    status: trigger.status,
    idempotent: false,
    message: 'Trigger in progress',
    finality: triggerFinality(trigger),
  };
}

export function buildResponseFromTrigger(trigger: Trigger, message: string): TriggerResponse {
  return {
    idempotencyKey: trigger.idempotency_key,
    actionKey: trigger.action_key,
    requestId: trigger.request_id,
    status: trigger.status,
    txHash: trigger.tx_hash ?? undefined,
    blockNumber: trigger.block_number ? Number(trigger.block_number) : undefined,
    idempotent: isActionAlreadyCompleted(trigger),
    message,
    finality: triggerFinality(trigger),
  };
}

/** The answer to a decision that came too late. `idempotent` says that it changed nothing. */
export const buildProcessedResponse = (trigger: Trigger): TriggerResponse => ({
  ...buildResponseFromTrigger(trigger, 'Trigger already processed'),
  idempotent: true,
});

export async function notifyTerminalStatus(
  notifier: Notifier | undefined,
  maxAttempts: number,
  trigger: Trigger,
  actionKey: string,
  status: TriggerStatus,
  message: string,
  attempt: number,
): Promise<void> {
  if (!notifier) return;

  const eventType =
    status === TriggerStatus.TERMINAL_FAILURE
      ? 'ORACLE_TRIGGER_TERMINAL_FAILURE'
      : 'ORACLE_TRIGGER_EXHAUSTED_NEEDS_REDRIVE';

  await notifier.notify({
    source: 'oracle',
    type: eventType,
    severity: 'critical',
    dedupKey: `oracle:${status}:${actionKey}`,
    message,
    correlation: {
      tradeId: trigger.trade_id,
      actionKey,
      requestId: trigger.request_id,
      txHash: trigger.tx_hash || undefined,
    },
    metadata: {
      triggerType: trigger.trigger_type,
      status,
      attempt,
      maxAttempts,
    },
  });
}
