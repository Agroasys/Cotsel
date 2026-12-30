/** SPDX-License-Identifier: Apache-2.0 */
import type { TransactionReceipt, TransactionResponse } from 'ethers';
import { verifyOrderEscrowV2Receipt, type ExpectedOrderEvent } from './orderEscrowV2Receipt';
import {
  correctionOutcomes,
  encodeOrderInstructionV2,
  milestones,
  type OrderInstructionV2,
} from './orderInstructionV2';

function expectedEvent({ binding, action }: OrderInstructionV2): ExpectedOrderEvent {
  const parties = {
    orderKey: binding.orderKey,
    buyer: binding.buyerAddress,
    supplier: binding.supplierAddress,
  };
  const finalTranche = BigInt(binding.finalTranche);
  switch (action.type) {
    case 'release_origin':
      return {
        ...parties,
        action: 'release_origin',
        amount: BigInt(binding.firstTranche),
        accruedFees: BigInt(binding.logisticsAmount) + BigInt(binding.platformFeesAmount),
      };
    case 'refund_unperformed': {
      const feesKept = BigInt(binding.policy.feesKeptBeforeOrigin);
      const amount = BigInt(binding.totalAmount) - feesKept;
      return { ...parties, action: 'refund_unperformed', amount, feesKept };
    }
    case 'confirm_dispatch':
      return {
        ...parties,
        action: 'confirm_dispatch',
        evidence: action.evidence,
        dispatchedAt: BigInt(action.dispatchedAt),
      };
    case 'record_notice':
      return {
        ...parties,
        action: 'record_notice',
        milestone: BigInt(milestones.indexOf(action.milestone)),
        evidence: action.notice,
      };
    case 'open_inspection':
      return {
        ...parties,
        action: 'open_inspection',
        evidence: action.evidence,
        notice: action.notice,
        deliveredAt: BigInt(action.deliveredAt),
      };
    case 'open_loss_review':
      return {
        ...parties,
        action: 'open_loss_review',
        evidence: action.evidence,
        notice: action.notice,
        lostAt: BigInt(action.lostAt),
      };
    case 'hold_correction':
      return { ...parties, action: 'hold_correction', correction: action.correction };
    case 'resolve_correction':
      return {
        ...parties,
        action: 'resolve_correction',
        correction: action.correction,
        review: action.review,
        kind: BigInt(correctionOutcomes.indexOf(action.outcome)),
        evidence: action.evidence,
        notice: action.notice,
        happenedAt: BigInt(action.happenedAt),
      };
    case 'release_accepted':
      return { ...parties, action: 'release_final', amount: finalTranche, byExpiry: false };
    case 'release_expired':
      return { ...parties, action: 'release_final', amount: finalTranche, byExpiry: true };
    case 'protect_dispute':
      return { ...parties, action: 'protect_dispute', evidence: action.evidence };
  }
}

/**
 * Confirms that one mined transaction is exactly this instruction. Events leave out some arguments, such
 * as the verified weight, so the call itself must match too. The caller must establish finality.
 */
export function verifyOrderInstructionReceiptV2(
  instruction: OrderInstructionV2,
  transaction: Pick<TransactionResponse, 'hash' | 'to' | 'data' | 'value' | 'chainId'>,
  receipt: Pick<TransactionReceipt, 'status' | 'to' | 'hash' | 'blockHash' | 'logs'>,
) {
  const { binding } = instruction;
  if (
    transaction.hash.toLowerCase() !== receipt.hash.toLowerCase() ||
    transaction.to?.toLowerCase() !== binding.escrowAddress ||
    transaction.value !== 0n ||
    transaction.data.toLowerCase() !== encodeOrderInstructionV2(instruction).toLowerCase()
  )
    return null;
  return verifyOrderEscrowV2Receipt(
    {
      chainId: BigInt(binding.chainId),
      escrow: binding.escrowAddress,
      asset: binding.tokenAddress,
    },
    transaction.chainId,
    receipt,
    expectedEvent(instruction),
  );
}
