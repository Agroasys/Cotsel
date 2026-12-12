/** SPDX-License-Identifier: Apache-2.0 */
import { createHash } from 'node:crypto';
import type { SettlementEventType } from './settlementStoreTypes';

export function settlementExecutionEventDedupeKey(
  handoffId: string,
  eventType: SettlementEventType,
  requestId: string,
): string {
  return createHash('sha256').update(`${handoffId}\n${eventType}\n${requestId}`).digest('hex');
}
