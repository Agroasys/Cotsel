import type { EventEnvelope } from '@agroasys/notifications';
import type { RunAlertPayload } from '../types';

export const RUN_ALERT_INTENT_EVENT = {
  type: 'cotsel.reconciliation-alert-intent',
  version: 'v1',
  producer: 'reconciliation',
  outbox: 'reconcile_alert_outbox',
} as const;

export function buildRunAlertEnvelope(
  runKey: string,
  alert: RunAlertPayload,
  eventId: string,
  occurredAt: Date,
): EventEnvelope<RunAlertPayload & { runKey: string }> {
  let tradeId: string | null;
  switch (alert.kind) {
    case 'CRITICAL_DRIFT':
      tradeId = alert.payload.finding.tradeId;
      break;
    case 'COVERAGE_BACKLOG':
      tradeId = null;
      break;
    case 'TRADE_CONTAINED':
    case 'TRADE_PAUSE_UNCONFIRMED':
      tradeId = alert.payload.tradeId;
      break;
    default: {
      const unregistered: never = alert;
      throw new Error(`Unregistered reconciliation alert intent: ${String(unregistered)}`);
    }
  }

  return {
    eventId,
    type: RUN_ALERT_INTENT_EVENT.type,
    schemaVersion: RUN_ALERT_INTENT_EVENT.version,
    producer: RUN_ALERT_INTENT_EVENT.producer,
    settlementId: tradeId,
    orderingKey:
      tradeId === null ? `reconciliation:run:${runKey}` : `reconciliation:trade:${tradeId}`,
    occurredAt: occurredAt.toISOString(),
    payload: { runKey, ...alert },
  };
}
