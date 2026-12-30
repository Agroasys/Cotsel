/** SPDX-License-Identifier: Apache-2.0 */
import {
  listOrderV2ChainLosses,
  listQuarantinedOrderV2Fees,
  listUnmatchedOrderV2Sweeps,
} from '../database/queries';
import type { OrderV2ChainLoss } from '../database/queries/orderV2Resolutions';
import type { TreasuryCloseIssue } from '../types';
import { periodIssue } from './closeIssues';
import { findOrderV2ReviewIssues } from './orderV2PeriodCoverage';
import type { ReconciliationGateService } from './reconciliationGate';

const CHAIN_LOSS_ISSUES: Record<
  OrderV2ChainLoss['problem'],
  [code: string, owner: TreasuryCloseIssue['owner'], message: string]
> = {
  LOST_SWEEP: [
    'ORDER_V2_SWEEP_LEFT_CHAIN',
    'TREASURY',
    'The withdrawal of an executed batch is no longer in the block that it was matched in',
  ],
  LOST_FEE: [
    'ORDER_V2_FEE_LEFT_CHAIN',
    'FINANCE',
    'A batch paid out a fee whose block left the chain, and no approved entry replaces it',
  ],
  HELD: [
    'ORDER_V2_HELD_FOR_CUSTODY',
    'TREASURY',
    'Custody and security look at this order or withdrawal',
  ],
};

/** Everything about the money of order escrow V2 that holds the close, beyond its entries and batches. */
export async function loadOrderV2PeriodIssues(
  endsAt: Date,
  unread: string | null,
  reconciliationGate: Pick<ReconciliationGateService, 'readOrderV2Review'>,
): Promise<TreasuryCloseIssue[]> {
  const [quarantinedFees, unmatchedSweeps, losses, reviewIssues] = await Promise.all([
    listQuarantinedOrderV2Fees(endsAt),
    listUnmatchedOrderV2Sweeps(endsAt),
    listOrderV2ChainLosses(endsAt),
    findOrderV2ReviewIssues(endsAt, () => reconciliationGate.readOrderV2Review()),
  ]);
  return [
    ...(unread ? [periodIssue('ORDER_V2_PERIOD_UNREAD', 'TREASURY', unread)] : []),
    ...reviewIssues,
    ...quarantinedFees.map((fee) =>
      periodIssue(
        'ORDER_V2_FEE_QUARANTINED',
        'FINANCE',
        fee.quarantine_reason,
        { feeEventId: fee.id, amountRaw: fee.amount_raw, transactionHash: fee.tx_hash },
        fee.order_key,
      ),
    ),
    ...losses.map((loss) =>
      periodIssue(
        ...CHAIN_LOSS_ISSUES[loss.problem],
        { feeEventId: loss.id, amountRaw: loss.amount_raw, transactionHash: loss.tx_hash },
        loss.order_key,
      ),
    ),
    ...unmatchedSweeps.map((sweep) =>
      periodIssue(
        'ORDER_V2_SWEEP_UNMATCHED',
        'TREASURY',
        'Fees left the order escrow V2, and no executed batch of Treasury accounts for them',
        {
          feeEventId: sweep.id,
          amountRaw: sweep.amount_raw,
          batchReference: sweep.sweep_batch_reference,
          transactionHash: sweep.tx_hash,
        },
      ),
    ),
  ];
}
