/** SPDX-License-Identifier: Apache-2.0 */
import type { SettlementHandoffRecord } from './settlementStoreTypes';

export const queues = ['attention', 'execution', 'delivery'] as const;
export type Queue = (typeof queues)[number];

// Fixed predicates, never user-supplied SQL. Order by urgency before applying the page limit.
const urgent =
  "(latest_event_type = 'chain_evidence_orphaned' OR execution_status = 'broadcast_unknown' OR reconciliation_status = 'drift')";
const execution = "execution_status IN ('rejected','failed','replaced','reverted')";
const delivery = "callback_status IN ('dead_letter','failed')";
export const queueFilters = {
  attention: `(${urgent} OR ${execution} OR ${delivery} OR execution_status = 'confirmation_pending')`,
  execution,
  delivery,
};
export const queueOrder = `CASE WHEN ${urgent} THEN 0 WHEN ${execution} OR callback_status = 'dead_letter' THEN 1 ELSE 2 END, created_at ASC, handoff_id ASC`;

export function exceptionPriority(h: SettlementHandoffRecord) {
  if (
    h.latestEventType === 'chain_evidence_orphaned' ||
    h.executionStatus === 'broadcast_unknown' ||
    h.reconciliationStatus === 'drift'
  )
    return 'critical';
  if (executionFailed(h) || h.callbackStatus === 'dead_letter') return 'high';
  if (h.callbackStatus === 'failed' || h.executionStatus === 'confirmation_pending')
    return 'review';
  return null;
}
function executionFailed(h: SettlementHandoffRecord) {
  return ['rejected', 'failed', 'replaced', 'reverted'].includes(h.executionStatus);
}
export function inQueue(h: SettlementHandoffRecord, queue: Queue) {
  if (queue === 'delivery') return ['dead_letter', 'failed'].includes(h.callbackStatus);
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
