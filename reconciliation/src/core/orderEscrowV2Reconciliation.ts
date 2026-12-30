import { isDeepStrictEqual } from 'node:util';
import { hashOrderSettlementPolicyV2, verifyOrderEscrowV2Receipt } from '@agroasys/sdk';
import type { JsonRpcProvider } from 'ethers';
import {
  collectOrderEvidence,
  describeOrderEvidence,
  orderFinancialEvents,
  type OrderChainEvidence,
  type ReviewScope,
} from './orderEscrowV2Evidence';
import type { DriftCode } from '../types';

export type IndexedOrderObservation = {
  chainId: string;
  escrowAddress: string;
  orderKey: string;
  eventName: string;
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  parameters: Record<string, string | boolean>;
};

export type OrderDiscrepancy = { code: DriftCode; message: string; details: string };

/**
 * The final chain disagrees with the signed funding or with the indexer about this order. Every other error
 * of a review only means that it could not decide, so it must not open or clear an incident.
 */
export class OrderDiscrepancyError extends Error {
  readonly discrepancy: OrderDiscrepancy;
  constructor(code: DriftCode, message: string, details: unknown) {
    super(message);
    this.name = 'OrderDiscrepancyError';
    this.discrepancy = {
      code,
      message,
      details: JSON.stringify(details, (_key, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    };
  }
}

/**
 * Review one order against a pinned finalized checkpoint. This result is evidence for a
 * reconciliation run. It does not issue authorizations or publish production coverage.
 */
export async function reconcileOrderEscrowV2(
  provider: JsonRpcProvider,
  scope: ReviewScope,
  observations: readonly IndexedOrderObservation[],
) {
  return compareOrderEvidence(await collectOrderEvidence(provider, scope), scope, observations);
}

/** Decides from complete evidence only. It reads nothing itself. */
function compareOrderEvidence(
  evidence: OrderChainEvidence,
  scope: ReviewScope,
  observations: readonly IndexedOrderObservation[],
) {
  const { trade, fundedAgreement, events } = evidence;
  const financialLog = (row: IndexedOrderObservation) =>
    orderFinancialEvents.some((name) => name === row.eventName);
  const expected = observations
    .filter(financialLog)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const chain = describeOrderEvidence(evidence);
  // Both witnesses have to give the same complete evidence, so every difference carries all of it.
  const discrepancy = (code: DriftCode, message: string, found: object) =>
    new OrderDiscrepancyError(code, message, { ...found, chain });
  if (events.length !== expected.length)
    throw discrepancy(
      events.length > expected.length ? 'INDEXER_TRADE_MISSING' : 'ONCHAIN_TRADE_MISSING',
      'Indexed event coverage differs from the finalized order history',
      { indexed: expected },
    );

  const terms = {
    orderKey: scope.orderKey,
    buyer: trade.buyer,
    supplier: trade.supplier,
  };
  const policyHash = hashOrderSettlementPolicyV2(trade.policy);
  const funded = trade.firstTranche + trade.finalTranche + trade.fees;
  const original = scope.originalFunding;
  const signed: [DriftCode, boolean][] = [
    [
      'PARTICIPANT_MISMATCH',
      trade.buyer.toLowerCase() === original.buyerAddress &&
        trade.supplier.toLowerCase() === original.supplierAddress,
    ],
    [
      'HASH_MISMATCH',
      fundedAgreement === original.fundedAgreementDigest &&
        policyHash === original.settlementPolicyHash,
    ],
    [
      'AMOUNT_MISMATCH',
      trade.firstTranche === original.firstTranche && trade.finalTranche === original.finalTranche,
    ],
    ['FEE_COMPONENT_MISMATCH', trade.fees === original.logisticsFee + original.platformFees],
  ];
  const different = signed.find(([, same]) => !same);
  if (different)
    throw discrepancy(
      different[0],
      'Finalized trade differs from the original order funding binding',
      { policyHash },
    );
  let remaining = 0n;
  let supplierPaid = 0n;
  let buyerRefunded = 0n;
  let accruedFees = 0n;
  // The signed terms keep one amount before origin and do not divide it between the fee classes.
  let feesKeptBeforeOrigin = 0n;
  let protectedByDispute = false;
  let fundingSeen = false;
  let originReleased = false;
  let closed = false;
  let current = events[0].log;
  const differs = (code: DriftCode, message: string) =>
    discrepancy(code, message, {
      transactionHash: current.transactionHash,
      logIndex: current.index,
      remaining,
      indexed: expected,
    });
  for (const [index, { log, name, parameters, receipt, timestamp }] of events.entries()) {
    current = log;
    const observed = expected[index];
    if (
      observed.eventName !== name ||
      observed.chainId !== String(scope.chainId) ||
      observed.escrowAddress !== scope.escrow.toLowerCase() ||
      observed.orderKey !== scope.orderKey ||
      observed.blockNumber !== log.blockNumber ||
      observed.blockHash !== log.blockHash.toLowerCase() ||
      observed.txHash !== log.transactionHash.toLowerCase() ||
      observed.logIndex !== log.index ||
      (!fundingSeen && name !== 'OrderFunded') ||
      closed
    )
      throw differs(
        'HASH_MISMATCH',
        'Indexed order event does not match the finalized chain evidence',
      );

    if (!isDeepStrictEqual(observed.parameters, parameters))
      throw differs(
        'AMOUNT_MISMATCH',
        'Indexed settlement amounts or evidence do not match the chain',
      );

    let action: Parameters<typeof verifyOrderEscrowV2Receipt>[3];
    switch (name) {
      case 'OrderFunded':
        if (
          fundingSeen ||
          log.blockNumber !== scope.fundingBlock ||
          log.blockHash.toLowerCase() !== original.fundingBlockHash ||
          log.transactionHash.toLowerCase() !== original.fundingTxHash
        )
          throw differs('HASH_MISMATCH', 'Order funding identity differs');
        action = { ...terms, action: 'fund', amount: funded, fundedAgreement, policyHash };
        remaining = funded;
        fundingSeen = true;
        break;
      case 'OriginReleased':
        if (originReleased || protectedByDispute)
          throw differs('AMOUNT_MISMATCH', 'Unexpected origin payout');
        action = {
          ...terms,
          action: 'release_origin',
          amount: trade.firstTranche,
          accruedFees: trade.fees,
        };
        supplierPaid += trade.firstTranche;
        accruedFees += trade.fees;
        remaining -= trade.firstTranche + trade.fees;
        originReleased = true;
        break;
      case 'DisputeProtected':
        if (protectedByDispute)
          throw differs('HASH_MISMATCH', 'Duplicate order dispute protection');
        action = { ...terms, action: 'protect_dispute', evidence: String(parameters.evidence) };
        protectedByDispute = true;
        break;
      case 'FinalRelease':
        if (!originReleased || protectedByDispute)
          throw differs('AMOUNT_MISMATCH', 'Unexpected final payout');
        action = {
          ...terms,
          action: 'release_final',
          amount: remaining,
          byExpiry: parameters.byExpiry === true,
        };
        supplierPaid += remaining;
        remaining = 0n;
        closed = true;
        break;
      case 'DisputeSettled':
        // Governance also acts after the long stop. The contract enforces which of the two applied.
        if (!protectedByDispute && BigInt(timestamp) <= trade.policy.longStopAt)
          throw differs(
            'AMOUNT_MISMATCH',
            'No protected order dispute or long stop for the resolution',
          );
        action = {
          ...terms,
          action: 'resolve_dispute',
          remaining,
          supplierAmount: BigInt(String(parameters.supplierAmount)),
          buyerAmount: BigInt(String(parameters.buyerAmount)),
          feesKept: originReleased ? 0n : trade.policy.feesKeptBeforeOrigin,
          evidence: String(parameters.resolution),
        };
        supplierPaid += action.supplierAmount;
        buyerRefunded += action.buyerAmount;
        feesKeptBeforeOrigin += action.feesKept;
        remaining = 0n;
        closed = true;
        break;
      case 'UnperformedOrderRefunded': {
        const feesKept = trade.policy.feesKeptBeforeOrigin;
        if (originReleased || protectedByDispute || !trade.policy.allowsOriginRefund)
          throw differs('AMOUNT_MISMATCH', 'Unexpected refund of an unperformed order');
        action = { ...terms, action: 'refund_unperformed', amount: remaining - feesKept, feesKept };
        buyerRefunded += action.amount;
        feesKeptBeforeOrigin += feesKept;
        remaining = 0n;
        closed = true;
        break;
      }
      default:
        throw new Error('Unexpected order event');
    }
    const verified = verifyOrderEscrowV2Receipt(scope, scope.chainId, receipt, action);
    if (!verified || verified.eventIndex !== log.index)
      throw differs(
        'AMOUNT_MISMATCH',
        'Finalized settlement event does not match its asset movements',
      );
  }

  if (
    !fundingSeen ||
    remaining !== trade.remaining ||
    closed !== (trade.phase === 4n) ||
    funded !== supplierPaid + buyerRefunded + accruedFees + feesKeptBeforeOrigin + remaining
  )
    throw differs('AMOUNT_MISMATCH', 'Order settlement accounting does not reconcile');
  return {
    protocol: 'order_v2' as const,
    orderKey: scope.orderKey,
    blockNumber: scope.checkpoint.number,
    blockHash: scope.checkpoint.hash,
    funded: funded.toString(),
    supplierPaid: supplierPaid.toString(),
    buyerRefunded: buyerRefunded.toString(),
    logisticsFees: (originReleased ? original.logisticsFee : 0n).toString(),
    platformFees: (originReleased ? original.platformFees : 0n).toString(),
    feesKeptBeforeOrigin: feesKeptBeforeOrigin.toString(),
    protectedBalance: remaining.toString(),
    verifiedFinancialEvents: events.length,
  };
}
