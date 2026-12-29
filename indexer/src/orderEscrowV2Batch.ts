import { safeTransactionHash, type IndexerContext } from './handlerContext';
import type { OrderEscrowV2Event } from './model';
import { orderEscrowV2Observation } from './orderEscrowV2Projection';
import { isNonRetryablePersistenceError } from './persistence';
import {
  describeError,
  haltOnPoisonLog,
  reportPoisonLog,
  type PoisonLogDeps,
  type PoisonLogInput,
} from './poisonLog';
import { ORDER_ESCROW_V2_ABI_FINGERPRINT } from './preflight';

export async function persistOrderEscrowV2Batch(
  ctx: IndexerContext,
  chainId: number,
  address: string,
  poisonDeps: PoisonLogDeps,
): Promise<void> {
  const events: OrderEscrowV2Event[] = [];
  const logs: Omit<PoisonLogInput, 'reason' | 'error'>[] = [];
  for (const block of ctx.blocks) {
    for (const log of block.logs) {
      if (log.address.toLowerCase() !== address) continue;
      const raw = {
        abiFingerprint: ORDER_ESCROW_V2_ABI_FINGERPRINT,
        blockNumber: block.header.height,
        blockHash: block.header.hash,
        txHash: safeTransactionHash(log),
        log,
      };
      try {
        const event = orderEscrowV2Observation(chainId, address, block.header, log, raw.txHash);
        events.push(event);
        logs.push({ ...raw, eventName: event.eventName });
      } catch (error) {
        return haltOnPoisonLog(poisonDeps, { ...raw, reason: 'UNDECODABLE', error });
      }
    }
  }

  try {
    if (events.length) await ctx.store.upsert(events);
  } catch (error) {
    if (isNonRetryablePersistenceError(error)) {
      const failure = new Error(
        `Order escrow V2 batch persistence failed: ${describeError(error)}`,
      );
      for (const log of logs)
        await reportPoisonLog(poisonDeps, { ...log, reason: 'HANDLER_FAILURE', error: failure });
    }
    throw error;
  }
}
