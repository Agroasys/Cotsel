/** SPDX-License-Identifier: Apache-2.0 */
import { config } from '../config';
import { listIngestionCursorStates } from '../database/queries';
import { ORDER_V2_FEE_CURSOR } from './settlementScope';
import { createSettlementProvider } from './settlementProvider';

/**
 * Why Treasury cannot know yet which order escrow V2 fees and sweeps belong to a period, or null when it read the
 * final chain past the end of it. Read this before the events of the period: later runs only add later events.
 */
export async function findUnreadOrderV2Period(endsAt: Date): Promise<string | null> {
  if (!config.orderEscrowV2) return null;
  const [cursor] = await listIngestionCursorStates([ORDER_V2_FEE_CURSOR]);
  // Not the last height that was read: after an orphaning the cursor goes back, and that height stays.
  const readThrough = (cursor?.nextBlockNumber ?? 0) - 1;
  if (readThrough < 0) return 'Treasury has not read any block of the order escrow V2';
  const provider = createSettlementProvider();
  try {
    const block = await provider?.getBlock(readThrough);
    if (!block) return 'The settlement RPC cannot say when the last read order escrow V2 block was';
    return block.timestamp * 1000 > endsAt.getTime()
      ? null
      : 'Treasury has not read the order escrow V2 past the end of the period';
  } catch {
    // The message of the provider can contain its address.
    return 'The settlement RPC cannot say when the last read order escrow V2 block was';
  } finally {
    void provider?.destroy();
  }
}
