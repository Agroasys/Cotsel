/** SPDX-License-Identifier: Apache-2.0 */
import { config } from '../config';
import {
  hasOrderV2FeeEvents,
  listIngestionCursorStates,
  sumOrderV2OutstandingFees,
} from '../database/queries';
import type { TreasuryCloseIssue } from '../types';
import type { OrderV2Review } from './orderV2ReconciliationGate';
import { ORDER_V2_FEE_CURSOR } from './ingestionCursors';
import { configuredScopes, type SettlementScope } from './settlementScope';
import { createSettlementProvider } from './settlementProvider';

/**
 * Every scope that a full close must cover. Recorded version 2 money counts also when the settings are gone:
 * otherwise removing a setting would close a period without it.
 */
export async function requiredScopes(): Promise<SettlementScope[]> {
  return config.orderEscrowV2 || (await hasOrderV2FeeEvents()) ? ['V1', 'V2'] : configuredScopes();
}

/** The last block below the cursor. After an orphaning the cursor goes back, and the last height that was read stays. */
async function readThroughBlock(): Promise<number> {
  const [cursor] = await listIngestionCursorStates([ORDER_V2_FEE_CURSOR]);
  return (cursor?.nextBlockNumber ?? 0) - 1;
}

/**
 * Why Treasury cannot know yet which order escrow V2 fees and sweeps happened until a moment, or null when it read the
 * final chain past it. Read this before the events: later runs only add later events. A caller that read the cursor
 * already gives it, so that both say the same.
 */
export async function findUnreadOrderV2(
  until: Date,
  moment = 'the end of the period',
  nextBlock?: number,
): Promise<{ reason: string; isOutage: boolean } | null> {
  const unread = (reason: string, isOutage = false) => ({ reason, isOutage });
  if (!config.orderEscrowV2)
    return unread(
      'Treasury recorded order escrow V2 fees, but the order escrow V2 is not configured',
    );
  const readThrough = nextBlock === undefined ? await readThroughBlock() : nextBlock - 1;
  if (readThrough < 0) return unread('Treasury has not read any block of the order escrow V2');
  const provider = createSettlementProvider();
  try {
    // The error of the provider can contain its address with a key, so only this sentence goes on.
    const block = await provider?.getBlock(readThrough).catch(() => null);
    if (!block)
      return unread(
        'The settlement RPC cannot say when the last read order escrow V2 block was',
        true,
      );
    return block.timestamp * 1000 > until.getTime()
      ? null
      : unread(`Treasury has not read the order escrow V2 past ${moment}`);
  } finally {
    provider?.destroy();
  }
}

/**
 * What the signed review of the whole deployment says against closing the period. The entries of Treasury alone
 * cannot show a fee that Treasury never recorded, so the total that the escrow holds must equal the books.
 */
export async function findOrderV2ReviewIssues(
  endsAt: Date,
  readReview: () => Promise<OrderV2Review>,
): Promise<TreasuryCloseIssue[]> {
  const issue = (
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ): TreasuryCloseIssue => ({
    code,
    severity: 'BLOCKING',
    owner: 'RECONCILIATION',
    message,
    trade_id: null,
    sweep_batch_id: null,
    ledger_entry_id: null,
    details,
  });
  if (!config.orderEscrowV2 || !config.chainId) return [];
  const { runKey, manifest, blockedReasons } = await readReview();
  if (!manifest || blockedReasons.length > 0)
    return [
      issue('ORDER_V2_REVIEW_UNAVAILABLE', blockedReasons.join('; '), { runKey, blockedReasons }),
    ];
  const { checkpoint, checkpointAt, fundingExport, treasuryAccrued } = manifest;
  const { exportId, cutoff } = fundingExport;
  const evidence = {
    runKey,
    checkpointBlock: checkpoint.number,
    checkpointAt,
    fundingExportId: exportId,
    fundingCutoff: cutoff,
  };
  if (![checkpointAt, cutoff].every((at) => Date.parse(at) > endsAt.getTime()))
    return [
      issue(
        'ORDER_V2_REVIEW_BEFORE_PERIOD_END',
        'The latest signed review of the order escrow V2 does not reach the end of the period',
        evidence,
      ),
    ];
  if ((await readThroughBlock()) < checkpoint.number)
    return [
      issue(
        'ORDER_V2_REVIEW_AHEAD_OF_BOOKS',
        'Treasury has not read all order escrow V2 blocks that the signed review covers',
        evidence,
      ),
    ];
  const recorded = await sumOrderV2OutstandingFees(
    { chainId: config.chainId, escrowAddress: config.orderEscrowV2.escrowAddress },
    checkpoint.number,
  );
  return String(recorded) === treasuryAccrued
    ? []
    : [
        issue(
          'ORDER_V2_FEES_DIFFER',
          'The fees in the order escrow V2 differ from the fees that Treasury recorded',
          { ...evidence, reviewedAmountRaw: treasuryAccrued, recordedAmountRaw: String(recorded) },
        ),
      ];
}
