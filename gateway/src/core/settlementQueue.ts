/** SPDX-License-Identifier: Apache-2.0 */
import type {
  SettlementCallbackDeliveryRecord,
  SettlementHandoffRecord,
} from './settlementStoreTypes';

export const queues = ['attention', 'execution', 'delivery'] as const;
export type Queue = (typeof queues)[number];

// Fixed predicates, never user-supplied SQL. Order by urgency before applying the page limit.
const urgent =
  "(latest_event_type = 'chain_evidence_orphaned' OR execution_status = 'broadcast_unknown' OR reconciliation_status = 'drift')";
const execution = "execution_status IN ('rejected','failed','replaced','reverted')";
// The handoff only carries its latest event's callback, so an earlier loss is read from the outbox.
const undelivered = (statuses: string) =>
  `(callback_status IN (${statuses}) OR handoff_id IN (SELECT handoff_id FROM settlement_callback_deliveries WHERE status IN (${statuses})))`;
const delivery = undelivered("'dead_letter','failed'");
// An in-flight handoff without a settlement event for this long is stalled. Callbacks are not progress.
const STALLED_AFTER_MS = 60 * 60 * 1000;
// `latest_event_at` holds UTC, and `created_at` holds the time of the session's zone.
const stalled = `(execution_status IN ('pending','accepted','queued','submitted')
    AND reconciliation_status <> 'matched'
    AND COALESCE(latest_event_at < NOW() AT TIME ZONE 'UTC' - INTERVAL '${STALLED_AFTER_MS} milliseconds',
                 created_at < NOW() - INTERVAL '${STALLED_AFTER_MS} milliseconds'))`;
/** What the queue adds to a handoff row. Needs `undeliveredCallbackJoin`. */
export const queueColumns = `"undeliveredCallback", ${stalled} AS "stalled"`;
/** Adds the worst undelivered callback of each handoff. Reads the lost deliveries only once. */
export const undeliveredCallbackJoin = `LEFT JOIN (
    SELECT handoff_id AS lost_handoff_id,
           CASE WHEN bool_or(status = 'dead_letter') THEN 'dead_letter' ELSE 'failed' END AS "undeliveredCallback"
    FROM settlement_callback_deliveries
    WHERE status IN ('dead_letter','failed')
    GROUP BY handoff_id
  ) lost ON lost_handoff_id = handoff_id`;
export const queueFilters = {
  attention: `(${urgent} OR ${execution} OR ${delivery} OR ${stalled} OR execution_status = 'confirmation_pending')`,
  execution,
  delivery,
};
export const queueOrder = `CASE WHEN ${urgent} THEN 0 WHEN ${execution} OR ${undelivered("'dead_letter'")} THEN 1 ELSE 2 END, created_at ASC, handoff_id ASC`;

/** The in-memory equivalent of `undeliveredCallbackJoin`. */
export function undeliveredCallback(
  handoffId: string,
  deliveries: Iterable<SettlementCallbackDeliveryRecord>,
): SettlementHandoffRecord['undeliveredCallback'] {
  let worst: SettlementHandoffRecord['undeliveredCallback'] = null;
  for (const delivery of deliveries) {
    if (delivery.handoffId !== handoffId) continue;
    if (delivery.status === 'dead_letter') return 'dead_letter';
    if (delivery.status === 'failed') worst = 'failed';
  }
  return worst;
}

/** The in-memory equivalent of `stalled`. */
export function isStalled(h: SettlementHandoffRecord): boolean {
  return (
    ['pending', 'accepted', 'queued', 'submitted'].includes(h.executionStatus) &&
    h.reconciliationStatus !== 'matched' &&
    Date.parse(h.latestEventAt ?? h.createdAt) < Date.now() - STALLED_AFTER_MS
  );
}

export function exceptionPriority(h: SettlementHandoffRecord) {
  if (
    h.latestEventType === 'chain_evidence_orphaned' ||
    h.executionStatus === 'broadcast_unknown' ||
    h.reconciliationStatus === 'drift'
  )
    return 'critical';
  if (executionFailed(h) || hasCallback(h, 'dead_letter')) return 'high';
  if (hasCallback(h, 'failed') || h.stalled || h.executionStatus === 'confirmation_pending')
    return 'review';
  return null;
}
function hasCallback(h: SettlementHandoffRecord, status: 'dead_letter' | 'failed') {
  return h.callbackStatus === status || h.undeliveredCallback === status;
}
function executionFailed(h: SettlementHandoffRecord) {
  return ['rejected', 'failed', 'replaced', 'reverted'].includes(h.executionStatus);
}
export function inQueue(h: SettlementHandoffRecord, queue: Queue) {
  if (queue === 'delivery') return hasCallback(h, 'dead_letter') || hasCallback(h, 'failed');
  return queue === 'execution' ? executionFailed(h) : exceptionPriority(h) !== null;
}
export function byPriority(a: SettlementHandoffRecord, b: SettlementHandoffRecord) {
  const rank = ['critical', 'high', 'review'];
  return (
    rank.indexOf(exceptionPriority(a)!) - rank.indexOf(exceptionPriority(b)!) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    a.handoffId.localeCompare(b.handoffId)
  );
}
