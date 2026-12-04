/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import { Logger } from '../logging/logger';
import type { CreateTradeCommandClaim, CreateTradeCommandStore } from './createTradeCommandStore';

export function maintainCreateTradeSigningLease(
  commands: Pick<CreateTradeCommandStore, 'renewSigning' | 'leaseHeartbeatIntervalMs'>,
  claim: CreateTradeCommandClaim,
) {
  let pending: Promise<void> | undefined;
  let lost = false;
  const timer = setInterval(() => {
    if (pending || lost) return;
    pending = commands
      .renewSigning(claim)
      .then((renewed) => {
        lost = !renewed;
      })
      .catch(() => {
        lost = true;
        Logger.error('Durable create-trade signing lease renewal failed', {
          commandId: claim.commandId,
        });
      })
      .finally(() => {
        pending = undefined;
      });
  }, commands.leaseHeartbeatIntervalMs);
  timer.unref();
  return {
    assertActive() {
      if (lost)
        throw new GatewayError(409, 'CONFLICT', 'Signing lease is no longer authoritative', {
          reason: 'command_signing_lease_lost',
        });
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
