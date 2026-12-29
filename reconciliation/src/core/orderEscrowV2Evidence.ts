import { isDeepStrictEqual } from 'node:util';
import {
  OrderEscrowV2__factory,
  hashOrderFundingV2,
  requireReviewedOrderEscrowCode,
} from '@agroasys/sdk';
import { keccak256, type JsonRpcProvider, type Log, type TransactionReceipt } from 'ethers';
import { inGroups } from '../utils/inGroups';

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

export type ReviewScope = {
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
  /**
   * The blocks with financial events of this order, when both witnesses already gave the same complete history of
   * the escrow. Without them the whole chain since the funding is read, which takes longer every day.
   */
  eventBlocks?: number[];
  originalFunding: OriginalOrderFunding;
  checkpoint: { number: number; hash: string };
};

/** One financial event with everything that its transaction says about it. */
export type OrderChainEvent = {
  log: Log;
  name: string;
  receipt: TransactionReceipt;
  /** Time of the block. The escrow allows some decisions only after the long stop. */
  timestamp: number;
  /** In the format of the indexer. */
  parameters: Record<string, unknown>;
};

/** Enough to read years of blocks within minutes, and few enough for one provider. */
export const LOG_REQUESTS_AT_ONCE = 8;

export function blockRanges(first: number, last: number, size: number) {
  const ranges: { fromBlock: number; toBlock: number }[] = [];
  for (let fromBlock = first; fromBlock <= last; fromBlock += size)
    ranges.push({ fromBlock, toBlock: Math.min(fromBlock + size - 1, last) });
  return ranges;
}

const canonical = (value: unknown) =>
  typeof value === 'bigint'
    ? value.toString()
    : typeof value === 'string'
      ? value.toLowerCase()
      : value;

/**
 * Reads everything that a review of this order needs from one endpoint, before anything is compared. Every
 * failure here is a plain error: incomplete evidence cannot show that an order is right or wrong.
 */
export async function collectOrderEvidence(provider: JsonRpcProvider, scope: ReviewScope) {
  const network = await provider.getNetwork();
  if (network.chainId !== scope.chainId || scope.fundingBlock > scope.checkpoint.number)
    throw new Error('Order reconciliation scope does not match the chain');

  requireSignedBinding(scope);

  const blockTag = scope.checkpoint.number;
  await requireFinalizedCheckpoint(provider, scope.checkpoint);
  await requireFundingTransaction(provider, scope);
  const escrow = await requireReviewedCode(provider, scope);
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
  const ranges = scope.eventBlocks
    ? [...new Set(scope.eventBlocks)].map((block) => ({ fromBlock: block, toBlock: block }))
    : blockRanges(scope.fundingBlock, blockTag, scope.logRange);
  const logs = (
    await inGroups(ranges, LOG_REQUESTS_AT_ONCE, (range) =>
      provider.getLogs({
        address: scope.escrow,
        topics: [eventTopics, scope.orderKey],
        ...range,
      }),
    )
  ).flat();
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  if (!logs.length) throw new Error('The chain witness has no event history of this order');
  const events = await Promise.all(logs.map((log) => readEvent(provider, scope, log)));
  const has = (...names: string[]) => events.some(({ name }) => names.includes(name));
  const phase = Number(trade.phase);
  if (
    !has('OrderFunded') ||
    (BigInt(trade.disputeEvidence) !== 0n && !has('DisputeProtected')) ||
    ((phase === 2 || phase === 3 || trade.handedOverAt !== 0n) && !has('OriginReleased')) ||
    (phase === 4 && !has('FinalRelease', 'DisputeSettled', 'UnperformedOrderRefunded'))
  )
    throw new Error('The chain witness has an incomplete event history of this order');
  // The node may have moved to another chain while it answered.
  await requireFinalizedCheckpoint(provider, scope.checkpoint);
  return { trade, fundedAgreement, events };
}
export type OrderChainEvidence = Awaited<ReturnType<typeof collectOrderEvidence>>;

async function readEvent(
  provider: JsonRpcProvider,
  scope: ReviewScope,
  log: Log,
): Promise<OrderChainEvent> {
  const event = escrowAbi.parseLog(log);
  const [receipt, block] = await Promise.all([
    provider.getTransactionReceipt(log.transactionHash),
    provider.getBlock(log.blockNumber),
  ]);
  const recorded = receipt?.logs.find(({ index }) => index === log.index);
  if (
    !event ||
    !block ||
    receipt?.status !== 1 ||
    receipt.hash !== log.transactionHash ||
    [log.blockHash, receipt.blockHash].some((hash) => hash !== block.hash) ||
    log.address.toLowerCase() !== scope.escrow ||
    recorded?.address !== log.address ||
    recorded.data !== log.data ||
    !isDeepStrictEqual([...recorded.topics], [...log.topics])
  )
    throw new Error('Finalized order receipt is unavailable or differs from the event history');
  return {
    log,
    name: event.name,
    receipt,
    timestamp: block.timestamp,
    parameters: Object.fromEntries(
      event.fragment.inputs.map((input, ordinal) => [input.name, canonical(event.args[ordinal])]),
    ),
  };
}

/** The complete chain evidence in one comparable form. Two witnesses prove a difference only with the same one. */
export function describeOrderEvidence({ trade, fundedAgreement, events }: OrderChainEvidence) {
  return {
    trade: [...trade].map(String),
    fundedAgreement,
    events: events.map(({ log, name, parameters, receipt }) => ({
      name,
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      logIndex: log.index,
      parameters,
      logs: receipt.logs.map(({ address, topics, data, index }) => ({
        address: address.toLowerCase(),
        topics: [...topics],
        data,
        index,
      })),
    })),
  };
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

/** The signed digest does not cover where the funding happened, so a wrong argument is a mistake as well. */
async function requireFundingTransaction(
  provider: JsonRpcProvider,
  { fundingBlock, originalFunding }: ReviewScope,
) {
  const [block, receipt] = await Promise.all([
    provider.getBlock(fundingBlock),
    provider.getTransactionReceipt(originalFunding.fundingTxHash),
  ]);
  if (
    !block?.hash ||
    block.hash.toLowerCase() !== originalFunding.fundingBlockHash ||
    receipt?.blockHash !== block.hash
  )
    throw new Error('The funding transaction is not in the given block of the reviewed chain');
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

/** The escrow and the contract of its roles run the code that was reviewed. */
export async function requireReviewedCode(
  provider: JsonRpcProvider,
  scope: Pick<
    ReviewScope,
    'escrow' | 'codehash' | 'governanceSource' | 'governanceCodehash' | 'checkpoint'
  >,
) {
  const blockTag = scope.checkpoint.number;
  await requireReviewedOrderEscrowCode(
    provider,
    { escrowAddress: scope.escrow, codehash: scope.codehash },
    blockTag,
  );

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
  return escrow;
}

/** Returns the final block of this witness, which can be far after the checkpoint. */
export async function requireFinalizedCheckpoint(
  provider: JsonRpcProvider,
  checkpoint: ReviewScope['checkpoint'],
): Promise<number> {
  const [finalized, anchor] = await Promise.all([
    provider.getBlock('finalized'),
    provider.getBlock(checkpoint.number),
  ]);
  if (!finalized || finalized.number < checkpoint.number || anchor?.hash !== checkpoint.hash)
    throw new Error('The review block is missing or not finalized on the reviewed chain');
  return finalized.number;
}
