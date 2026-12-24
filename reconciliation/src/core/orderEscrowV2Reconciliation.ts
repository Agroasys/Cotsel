import { isDeepStrictEqual } from 'node:util';
import {
  OrderEscrowV2__factory,
  hashOrderFundingV2,
  hashOrderSettlementPolicyV2,
  verifyOrderEscrowV2Receipt,
} from '@agroasys/sdk';
import { keccak256, type JsonRpcProvider, type Log } from 'ethers';
import type { DriftCode } from '../types';

const escrowAbi = OrderEscrowV2__factory.createInterface();
/** Every event that funds an order, protects its money or moves it. */
export const orderFinancialEvents = [
  'OrderFunded',
  'OriginReleased',
  'DisputeProtected',
  'FinalRelease',
  'DisputeSettled',
  'UnperformedOrderRefunded',
] as const;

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

export type OriginalOrderFunding = {
  fundingTxHash: string;
  fundingBlockHash: string;
  fundedAgreementDigest: string;
  settlementPolicyHash: string;
  /** Signed revision, legal terms and fee classes. The contract stores only the fee total. */
  revision: bigint;
  ricardianHash: string;
  logisticsFee: bigint;
  platformFees: bigint;
  buyerAddress: string;
  supplierAddress: string;
  totalAmount: bigint;
  firstTranche: bigint;
  finalTranche: bigint;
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

type ReviewScope = {
  chainId: bigint;
  escrow: string;
  asset: string;
  codehash: string;
  /** The contract that supplies every role. Its address never changes, so it is pinned with its code. */
  governanceSource: string;
  governanceCodehash: string;
  /** Largest block range of one log request. */
  logRange: number;
  orderKey: string;
  fundingBlock: number;
  originalFunding: OriginalOrderFunding;
  checkpoint: { number: number; hash: string };
};

/**
 * Review one order against a pinned finalized checkpoint. This result is evidence for a
 * reconciliation run. It does not issue authorizations or publish production coverage.
 */
export async function reconcileOrderEscrowV2(
  provider: JsonRpcProvider,
  scope: ReviewScope,
  observations: readonly IndexedOrderObservation[],
) {
  const network = await provider.getNetwork();
  if (network.chainId !== scope.chainId || scope.fundingBlock > scope.checkpoint.number)
    throw new Error('Order reconciliation scope does not match the chain');

  requireSignedBinding(scope);

  const blockTag = scope.checkpoint.number;
  await requireFinalizedCheckpoint(provider, scope.checkpoint);
  if (keccak256(await provider.getCode(scope.escrow, blockTag)) !== scope.codehash)
    throw new Error('Order escrow deployment code does not match its reviewed identity');

  const escrow = OrderEscrowV2__factory.connect(scope.escrow, provider);
  const [governanceSource, governanceCode] = await Promise.all([
    escrow.governanceSource({ blockTag }),
    provider.getCode(scope.governanceSource, blockTag),
  ]);
  if (
    governanceSource.toLowerCase() !== scope.governanceSource ||
    keccak256(governanceCode) !== scope.governanceCodehash
  )
    throw new Error('Order escrow roles come from a different contract than the reviewed one');
  const [asset, trade, fundedAgreement] = await Promise.all([
    escrow.asset({ blockTag }),
    escrow.getTrade(scope.orderKey, { blockTag }),
    escrow.fundedAgreement(scope.orderKey, { blockTag }),
  ]);
  if (asset.toLowerCase() !== scope.asset.toLowerCase() || trade.phase === 0n)
    throw new Error('No funded order in the reviewed deployment and asset');

  const eventTopics = orderFinancialEvents.map((name) => {
    const event = escrowAbi.getEvent(name);
    if (!event) throw new Error('Reviewed escrow ABI is incomplete');
    return event.topicHash;
  });
  const financialLog = (row: IndexedOrderObservation) =>
    orderFinancialEvents.some((name) => name === row.eventName);
  const expected = observations
    .filter(financialLog)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const logs: Log[] = [];
  for (let fromBlock = scope.fundingBlock; fromBlock <= blockTag; fromBlock += scope.logRange) {
    logs.push(
      ...(await provider.getLogs({
        address: scope.escrow,
        topics: [eventTopics, scope.orderKey],
        fromBlock,
        toBlock: Math.min(fromBlock + scope.logRange - 1, blockTag),
      })),
    );
  }
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  if (!logs.length) throw new Error('The chain witness has no event history of this order');
  const place = (row: { blockNumber: number; txHash: string; logIndex: number }) =>
    `${row.blockNumber}:${row.txHash}:${row.logIndex}`;
  if (logs.length !== expected.length)
    throw new OrderDiscrepancyError(
      logs.length > expected.length ? 'INDEXER_TRADE_MISSING' : 'ONCHAIN_TRADE_MISSING',
      'Indexed event coverage differs from the finalized order history',
      {
        chain: logs.map((log) =>
          place({
            blockNumber: log.blockNumber,
            txHash: log.transactionHash.toLowerCase(),
            logIndex: log.index,
          }),
        ),
        indexed: expected.map(place),
      },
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
    throw new OrderDiscrepancyError(
      different[0],
      'Finalized trade differs from the original order funding binding',
      { trade: trade.map(String), fundedAgreement, policyHash },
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
  let current = logs[0];
  const differs = (code: DriftCode, message: string) =>
    new OrderDiscrepancyError(code, message, {
      transactionHash: current.transactionHash,
      logIndex: current.index,
      remaining,
      chainRemaining: trade.remaining,
      phase: trade.phase,
    });
  for (const [index, log] of logs.entries()) {
    current = log;
    const event = escrowAbi.parseLog(log);
    const observed = expected[index];
    if (
      !event ||
      observed.eventName !== event.name ||
      observed.chainId !== String(scope.chainId) ||
      observed.escrowAddress !== scope.escrow.toLowerCase() ||
      observed.orderKey !== scope.orderKey ||
      observed.blockNumber !== log.blockNumber ||
      observed.blockHash !== log.blockHash.toLowerCase() ||
      observed.txHash !== log.transactionHash.toLowerCase() ||
      observed.logIndex !== log.index ||
      (!fundingSeen && event.name !== 'OrderFunded') ||
      closed
    )
      throw differs(
        'HASH_MISMATCH',
        'Indexed order event does not match the finalized chain evidence',
      );

    const chainParameters = Object.fromEntries(
      event.fragment.inputs.map((input, ordinal) => {
        const value: unknown = event.args[ordinal];
        const canonical =
          typeof value === 'bigint'
            ? value.toString()
            : typeof value === 'string'
              ? value.toLowerCase()
              : value;
        return [input.name, canonical];
      }),
    );
    if (!isDeepStrictEqual(observed.parameters, chainParameters))
      throw differs(
        'AMOUNT_MISMATCH',
        'Indexed settlement amounts or evidence do not match the chain',
      );

    const receipt = await provider.getTransactionReceipt(log.transactionHash);
    if (!receipt || receipt.blockHash !== log.blockHash)
      throw new Error('Finalized order receipt is unavailable');

    let action: Parameters<typeof verifyOrderEscrowV2Receipt>[3];
    switch (event.name) {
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
        action = { ...terms, action: 'protect_dispute', evidence: event.args.evidence };
        protectedByDispute = true;
        break;
      case 'FinalRelease':
        if (!originReleased || protectedByDispute)
          throw differs('AMOUNT_MISMATCH', 'Unexpected final payout');
        action = {
          ...terms,
          action: 'release_final',
          amount: remaining,
          byExpiry: event.args.byExpiry,
        };
        supplierPaid += remaining;
        remaining = 0n;
        closed = true;
        break;
      case 'DisputeSettled':
        // Governance also acts after the long stop. The contract enforces which of the two applied.
        if (!protectedByDispute && !(await pastLongStop(provider, log.blockHash, trade.policy)))
          throw differs(
            'AMOUNT_MISMATCH',
            'No protected order dispute or long stop for the resolution',
          );
        action = {
          ...terms,
          action: 'resolve_dispute',
          remaining,
          supplierAmount: event.args.supplierAmount,
          buyerAmount: event.args.buyerAmount,
          feesKept: originReleased ? 0n : trade.policy.feesKeptBeforeOrigin,
          evidence: event.args.resolution,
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
    const verified = verifyOrderEscrowV2Receipt(scope, network.chainId, receipt, action);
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
  await requireFinalizedCheckpoint(provider, scope.checkpoint);
  return {
    protocol: 'order_v2' as const,
    orderKey: scope.orderKey,
    blockNumber: blockTag,
    blockHash: scope.checkpoint.hash,
    funded: funded.toString(),
    supplierPaid: supplierPaid.toString(),
    buyerRefunded: buyerRefunded.toString(),
    logisticsFees: (originReleased ? original.logisticsFee : 0n).toString(),
    platformFees: (originReleased ? original.platformFees : 0n).toString(),
    feesKeptBeforeOrigin: feesKeptBeforeOrigin.toString(),
    protectedBalance: remaining.toString(),
    verifiedFinancialEvents: logs.length,
  };
}

async function pastLongStop(
  provider: JsonRpcProvider,
  blockHash: string,
  policy: { longStopAt: bigint },
): Promise<boolean> {
  const block = await provider.getBlock(blockHash);
  if (!block) throw new Error('A finalized block is unavailable');
  return BigInt(block.timestamp) > policy.longStopAt;
}

/** A file that does not hash to its own digest is a mistake of the caller and says nothing about the order. */
function requireSignedBinding(scope: ReviewScope) {
  const original = scope.originalFunding;
  const digest = hashOrderFundingV2(scope, {
    ...original,
    orderKey: scope.orderKey,
    buyer: original.buyerAddress,
    supplier: original.supplierAddress,
    policyHash: original.settlementPolicyHash,
    total: original.totalAmount,
  });
  if (digest !== original.fundedAgreementDigest)
    throw new Error('The funding binding differs from the agreement both companies signed');
}

/** Whether governance stopped this order on chain at the reviewed final block. */
export async function isOrderPausedAt(
  provider: JsonRpcProvider,
  scope: Pick<ReviewScope, 'escrow' | 'orderKey' | 'checkpoint'>,
): Promise<boolean> {
  await requireFinalizedCheckpoint(provider, scope.checkpoint);
  return OrderEscrowV2__factory.connect(scope.escrow, provider).orderPaused(scope.orderKey, {
    blockTag: scope.checkpoint.number,
  });
}

async function requireFinalizedCheckpoint(
  provider: JsonRpcProvider,
  checkpoint: ReviewScope['checkpoint'],
) {
  const [finalized, anchor] = await Promise.all([
    provider.getBlock('finalized'),
    provider.getBlock(checkpoint.number),
  ]);
  if (!finalized || finalized.number < checkpoint.number || anchor?.hash !== checkpoint.hash)
    throw new Error('The review block is missing or not finalized on the reviewed chain');
}
