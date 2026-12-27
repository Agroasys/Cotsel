import type { BlockData, DataHandlerContext } from '@subsquid/evm-processor';
import type { Store } from '@subsquid/typeorm-store';
import { contractInterface } from './abi';
import { type Fields } from './processor';
import { ClaimType, Trade } from './model';

export type IndexerContext = DataHandlerContext<Store, Fields>;
export type IndexerBlock = BlockData<Fields>;
export type DecodedEscrowLog = NonNullable<ReturnType<typeof contractInterface.parseLog>>;

export const CLAIM_TYPE_VALUES = Object.values(ClaimType);

// helper
export async function getOrLoadTrade(
  tradeId: string,
  trades: Map<string, Trade>,
  ctx: IndexerContext,
): Promise<Trade> {
  let trade = trades.get(tradeId);
  if (trade) {
    return trade;
  }

  trade = await ctx.store.get(Trade, tradeId);
  if (trade) {
    trades.set(tradeId, trade);
    return trade;
  }

  throw new Error(
    `Required parent trade ${tradeId} is missing; hold the checkpoint and replay after correcting event coverage`,
  );
}

/** A trade ID can have only one set of locked terms across all replays. */
export function assertSameTradeLock(stored: Trade, incoming: Trade): void {
  if (
    stored.tradeId !== incoming.tradeId ||
    stored.buyer !== incoming.buyer ||
    stored.supplier !== incoming.supplier ||
    stored.totalAmountLocked !== incoming.totalAmountLocked ||
    stored.logisticsAmount !== incoming.logisticsAmount ||
    stored.platformFeesAmount !== incoming.platformFeesAmount ||
    stored.platformFeeNetAmount !== incoming.platformFeeNetAmount ||
    stored.settlementSupportFeeAmount !== incoming.settlementSupportFeeAmount ||
    stored.supplierFirstTranche !== incoming.supplierFirstTranche ||
    stored.supplierSecondTranche !== incoming.supplierSecondTranche ||
    stored.ricardianHash !== incoming.ricardianHash ||
    stored.createdAt.getTime() !== incoming.createdAt.getTime()
  ) {
    throw new Error('Replayed trade lock conflicts with the stored trade');
  }
}

/**
 * The transaction is requested for every escrow log, but a log we cannot
 * project is exactly the case where that assumption may not hold. An empty
 * hash still yields a unique quarantine identity, because the log index is
 * unique within its block.
 */
export function safeTransactionHash(log: IndexerBlock['logs'][number]): string {
  try {
    return log.getTransaction().hash.toLowerCase();
  } catch {
    return '';
  }
}

const SETTLEMENT_SUPPORT_FEE_BASE_UNITS = 4_000_000n;

export function splitPlatformFeeComponents(platformFeesAmount: bigint): {
  platformFeeNetAmount: bigint;
  settlementSupportFeeAmount: bigint;
} {
  const settlementSupportFeeAmount =
    platformFeesAmount < SETTLEMENT_SUPPORT_FEE_BASE_UNITS
      ? platformFeesAmount
      : SETTLEMENT_SUPPORT_FEE_BASE_UNITS;

  return {
    platformFeeNetAmount: platformFeesAmount - settlementSupportFeeAmount,
    settlementSupportFeeAmount,
  };
}
