/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';

/** Stops new contract exposure without stopping existing-trade processing. */
export function assertNewTradeIntakeOpen(paused: boolean | undefined): void {
  if (paused)
    throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'New trade intake is paused', {
      reason: 'new_trade_intake_paused',
    });
}
