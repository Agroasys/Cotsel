import { isDeepStrictEqual } from 'node:util';
import { orderEscrowV2Interface } from './abi';
import { buildEvmEventId } from './eventIdentity';
import { safeTransactionHash, type IndexerBlock, type IndexerContext } from './handlerContext';
import { OrderEscrowV2Event, OverviewSnapshot } from './model';
import { OVERVIEW_SNAPSHOT_ID } from './overviewAggregate';
import { isNonRetryablePersistenceError } from './persistence';
import {
  describeError,
  haltOnPoisonLog,
  reportPoisonLog,
  type PoisonLogDeps,
  type PoisonLogInput,
} from './poisonLog';
import { ORDER_ESCROW_V2_ABI_FINGERPRINT } from './preflight';
import { assertReplayMatches } from './replay';
import { zeroPadValue, toBeHex } from 'ethers';

export function orderEscrowV2Observation(
  chainId: number,
  address: string,
  block: IndexerBlock['header'],
  log: Pick<
    IndexerBlock['logs'][number],
    'data' | 'topics' | 'logIndex' | 'transactionIndex' | 'address'
  >,
  txHash: string,
): OrderEscrowV2Event {
  if (log.address.toLowerCase() !== address)
    throw new Error('Order escrow event came from an unbound deployment');
  if (!/^0x[0-9a-f]{64}$/i.test(txHash)) throw new Error('Missing escrow transaction identity');
  const event = orderEscrowV2Interface.parseLog(log);
  if (!event) throw new Error('Order escrow V2 event did not decode');
  const parameters: Record<string, string | boolean> = {};
  for (const [index, input] of event.fragment.inputs.entries()) {
    const value: unknown = event.args[index];
    if (typeof value === 'bigint') parameters[input.name] = value.toString();
    else if (typeof value === 'string') parameters[input.name] = value.toLowerCase();
    else if (typeof value === 'boolean') parameters[input.name] = value;
    else throw new Error('Order escrow V2 event parameter is not supported');
  }
  const orderKey =
    typeof parameters.key === 'string'
      ? parameters.key
      : event.name === 'OrderProtectionChanged' &&
          parameters.scope === '2' &&
          typeof parameters.tradeId === 'string'
        ? zeroPadValue(toBeHex(BigInt(parameters.tradeId)), 32)
        : null;
  return new OrderEscrowV2Event({
    id: `${chainId}:${address}:${buildEvmEventId(txHash.toLowerCase(), log.logIndex)}`,
    chainId: String(chainId),
    escrowAddress: address,
    orderKey,
    eventName: event.name,
    blockNumber: block.height,
    blockHash: block.hash.toLowerCase(),
    txHash: txHash.toLowerCase(),
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
    occurredAt: new Date(block.timestamp),
    parameters,
  });
}

export async function processOrderEscrowV2Batch(
  ctx: IndexerContext,
  poisonDeps: PoisonLogDeps,
  chainId: number,
  address: string,
): Promise<void> {
  const events = new Map<string, OrderEscrowV2Event>();
  const logs = new Map<string, Omit<PoisonLogInput, 'reason' | 'error'>>();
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
      let event: OrderEscrowV2Event;
      try {
        event = orderEscrowV2Observation(chainId, address, block.header, log, raw.txHash);
      } catch (error) {
        return haltOnPoisonLog(poisonDeps, { ...raw, reason: 'UNDECODABLE', error });
      }
      const previous = events.get(event.id);
      if (previous) {
        if (isDeepStrictEqual(previous, event)) continue;
        return haltOnPoisonLog(poisonDeps, {
          ...raw,
          reason: 'HANDLER_FAILURE',
          eventName: event.eventName,
          error: new Error('Conflicting escrow logs have the same event identity'),
        });
      }
      events.set(event.id, event);
      logs.set(event.id, { ...raw, eventName: event.eventName });
    }
  }

  const additions = await assertReplayMatches(ctx.store, poisonDeps, [...events.values()], logs);

  try {
    if (additions.length) await ctx.store.insert(additions);
    if (events.size) await ctx.store.upsert([...events.values()]);
  } catch (error) {
    if (isNonRetryablePersistenceError(error)) {
      const failure = new Error(
        `Order escrow V2 batch persistence failed: ${describeError(error)}`,
      );
      for (const log of logs.values())
        await reportPoisonLog(poisonDeps, { ...log, reason: 'HANDLER_FAILURE', error: failure });
    }
    throw error;
  }

  // Stored with the events, so a reader can tell a quiet escrow from blocks that are not indexed yet. The
  // version 1 trade counters stay zero.
  const last = ctx.blocks[ctx.blocks.length - 1]?.header;
  if (last)
    await ctx.store.upsert(
      new OverviewSnapshot({
        id: OVERVIEW_SNAPSHOT_ID,
        totalTrades: 0,
        lockedTrades: 0,
        stage1Trades: 0,
        stage2Trades: 0,
        completedTrades: 0,
        disputedTrades: 0,
        cancelledTrades: 0,
        lastProcessedBlock: BigInt(last.height),
        lastIndexedAt: new Date(last.timestamp || 0),
        lastTradeEventAt: null,
      }),
    );
}
