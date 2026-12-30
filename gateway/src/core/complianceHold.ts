/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ComplianceStore } from './complianceStore';

/** Error `details.reason` of a release that waits for Compliance. */
export const COMPLIANCE_HOLD = 'compliance_hold';

/**
 * Says why Compliance holds a trade, or null when it does not. A trade without a compliance record is not held. A failed read throws: it is not a pass.
 */
export async function findComplianceHold(
  tradeId: string,
  store: Pick<ComplianceStore, 'getTradeStatus' | 'getLatestDecision'>,
): Promise<string | null> {
  const status = await store.getTradeStatus(tradeId);
  if (status?.oracleProgressionBlocked) return 'Compliance has blocked progression of this trade.';
  if (status?.currentResult === 'DENY') return 'The latest compliance decision is a denial.';
  if (status?.latestReasonCode === 'CMP_OVERRIDE_ACTIVE') {
    const decision = await store.getLatestDecision(tradeId);
    if (decision?.blockState === 'blocked' || decision?.blockState === 'resume_pending')
      return 'Compliance has blocked progression of this trade.';
    if (decision?.result === 'DENY') return 'The latest compliance decision is a denial.';
    const overrideWindowEndsAt = decision?.overrideWindowEndsAt;
    if (!overrideWindowEndsAt || !(Date.parse(overrideWindowEndsAt) > Date.now()))
      return 'The compliance override has expired.';
  }
  return null;
}
