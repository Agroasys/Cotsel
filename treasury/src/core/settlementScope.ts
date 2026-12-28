/** SPDX-License-Identifier: Apache-2.0 */
import { config } from '../config';

/**
 * The two escrow deployments that Treasury accounts for. Each has its own indexer, cursors, reconciliation run and
 * freshness, so that a problem in one does not stop the money of the other.
 */
export const SETTLEMENT_SCOPES = ['V1', 'V2'] as const;
export type SettlementScope = (typeof SETTLEMENT_SCOPES)[number];

export const TRADE_EVENT_CURSOR = 'trade_events';
export const CLAIM_EVENT_CURSOR = 'claim_events';
export const ORDER_V2_FEE_CURSOR = 'order_v2_fee_events';

/** The cursors of one scope advance in the same run, so its freshness is judged across all of them. */
export const SCOPE_CURSORS: Readonly<Record<SettlementScope, string[]>> = {
  V1: [TRADE_EVENT_CURSOR, CLAIM_EVENT_CURSOR],
  V2: [ORDER_V2_FEE_CURSOR],
};

export const configuredScopes = (): SettlementScope[] =>
  config.orderEscrowV2 ? ['V1', 'V2'] : ['V1'];

/** The ledger names a version 2 order by its 32-byte key. A version 1 trade id is a decimal number. */
export const isOrderKey = (tradeId: string) => /^0x[0-9a-f]{64}$/.test(tradeId);

export const scopeOfTrade = (tradeId: string): SettlementScope =>
  isOrderKey(tradeId) ? 'V2' : 'V1';
