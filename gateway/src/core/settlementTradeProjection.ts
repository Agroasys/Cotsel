/** SPDX-License-Identifier: Apache-2.0 */
import type { SettlementHandoffRecord, TradeSettlementProjection } from './settlementStoreTypes';

function upstreamOrderId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id) ? id : null;
}

function upstreamOrderReference(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reference = value.trim();
  return reference.length > 0 &&
    reference.length <= 200 &&
    !/[\u0000-\u001f\u007f]/u.test(reference)
    ? reference
    : null;
}

/** Keep the dashboard projection allowlisted; handoff metadata can contain private provider data. */
export function projectSettlementTrade(
  handoff: SettlementHandoffRecord,
): TradeSettlementProjection {
  return {
    handoffId: handoff.handoffId,
    platformId: handoff.platformId,
    platformHandoffId: handoff.platformHandoffId,
    upstreamOrderId: upstreamOrderId(handoff.metadata?.orderId),
    upstreamOrderReference: upstreamOrderReference(handoff.metadata?.orderReference),
    phase: handoff.phase,
    settlementChannel: handoff.settlementChannel,
    displayCurrency: handoff.displayCurrency,
    displayAmount: handoff.displayAmount,
    exactAmounts: handoff.exactAmounts,
    executionStatus: handoff.executionStatus,
    reconciliationStatus: handoff.reconciliationStatus,
    callbackStatus: handoff.callbackStatus,
    undeliveredCallback: handoff.undeliveredCallback ?? null,
    providerStatus: handoff.providerStatus,
    txHash: handoff.txHash,
    externalReference: handoff.externalReference,
    latestEventType: handoff.latestEventType,
    latestEventDetail: handoff.latestEventDetail,
    latestEventAt: handoff.latestEventAt,
    callbackDeliveredAt: handoff.callbackDeliveredAt,
    settlementTemplate: handoff.settlementTemplate ?? null,
    createdAt: handoff.createdAt,
    updatedAt: handoff.updatedAt,
  };
}
