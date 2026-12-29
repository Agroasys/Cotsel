/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reads what one Order Escrow V2 event did to the fees, from the finalized chain only.
 *
 * The contract stores and emits one fee total. The division into logistics and platform fees exists only in the
 * agreement that both companies signed, which the funding transaction carries. That agreement is accepted when it
 * hashes to the digest that the escrow itself recorded, so no other service has to be believed.
 */
import {
  OrderEscrowV2__factory,
  hashOrderFundingV2,
  requireReviewedOrderEscrowCode,
  splitPlatformFeeComponents,
} from '@agroasys/sdk';
import type { TreasuryComponent } from '../types';
import {
  computeLogIdentityHash,
  normalizeBlockHash,
  type SettlementLog,
  type SettlementReceipt,
} from './chainCanonicality';
import { ORDER_V2_FEE_EVENTS, type OrderV2EventLocation } from '../indexer/orderV2Client';

const escrowAbi = OrderEscrowV2__factory.createInterface();
const FEE_TOPICS = ORDER_V2_FEE_EVENTS.map(
  (name) => escrowAbi.getEvent(name as 'OriginReleased').topicHash,
);
/** Public nodes refuse wide log queries, or cut their answers. */
const LOG_RANGE_BLOCKS = 2000;

export interface OrderV2Deployment {
  chainId: number;
  escrowAddress: string;
  usdcAddress: string;
  /** Reviewed runtime code. Another contract at this address can emit the same events. */
  codehash: string;
  deploymentBlock: number;
}

export interface OrderV2ChainReader {
  getBlock(blockNumber: number): Promise<{ hash: string | null; timestamp: number } | null>;
  getTransactionReceipt(txHash: string): Promise<SettlementReceipt | null>;
  getTransaction(txHash: string): Promise<{ to: string | null; data: string } | null>;
  call(request: { to: string; data: string; blockTag: number }): Promise<string>;
  getCode(address: string, blockTag: number): Promise<string>;
  getLogs(filter: {
    address: string;
    topics: string[][];
    fromBlock: number;
    toBlock: number;
  }): Promise<ReadonlyArray<{ transactionHash: string; blockNumber: number; index: number }>>;
}

export interface OrderV2FeeComponent {
  componentType: TreasuryComponent;
  amountRaw: string;
  metadata: Record<string, string>;
}

export interface OrderV2FeeEvent {
  eventName: string;
  txHash: string;
  logIndex: number;
  logIdentityHash: string;
  blockNumber: number;
  blockHash: string;
  occurredAt: Date;
  amountRaw: string;
  effect:
    | { disposition: 'BOOKED'; orderKey: string; components: OrderV2FeeComponent[] }
    | { disposition: 'QUARANTINED'; orderKey: string; reason: string }
    | { disposition: 'SWEPT'; batchReference: string; receiver: string };
}

export class OrderV2FeeReader {
  constructor(
    private readonly chain: OrderV2ChainReader,
    private readonly deployment: OrderV2Deployment,
    private readonly findFunding: (orderKey: string) => Promise<OrderV2EventLocation>,
  ) {}

  requireReviewedCode(blockNumber?: number): Promise<void> {
    return requireReviewedOrderEscrowCode(this.chain, this.deployment, blockNumber);
  }

  /** An answer without a block is an outage, never proof of a reorganization. */
  async readBlockHash(blockNumber: number): Promise<string> {
    const hash = normalizeBlockHash((await this.chain.getBlock(blockNumber))?.hash);
    if (!hash) throw new Error(`Settlement RPC did not return block ${blockNumber}`);
    return hash;
  }

  /** Null when the event is genuine and moved no fees. Everything that cannot be proven is an error. */
  async read(location: OrderV2EventLocation): Promise<OrderV2FeeEvent | null> {
    const { event, log, blockHash, occurredAt } = await this.readLog(location);
    const found = (amount: bigint, effect: OrderV2FeeEvent['effect']): OrderV2FeeEvent => ({
      eventName: event.name,
      txHash: location.txHash,
      logIndex: location.logIndex,
      logIdentityHash: computeLogIdentityHash(log),
      blockNumber: location.blockNumber,
      blockHash,
      occurredAt,
      amountRaw: amount.toString(),
      effect,
    });
    if (event.name === 'TreasurySwept')
      return found(event.args.amount, {
        disposition: 'SWEPT',
        batchReference: String(event.args.batch).toLowerCase(),
        receiver: String(event.args.receiver).toLowerCase(),
      });

    const isRelease = event.name === 'OriginReleased';
    if (!isRelease && event.name !== 'UnperformedOrderRefunded' && event.name !== 'DisputeSettled')
      throw new Error(`Order escrow V2 event ${event.name} does not move fees`);
    const amount: bigint = isRelease ? event.args.fees : event.args.feesKept;
    if (amount === 0n) return null;
    const orderKey = String(event.args.key).toLowerCase();
    const signed = await this.readSignedFees(orderKey, location.blockNumber);
    if (!signed)
      return found(amount, {
        disposition: 'QUARANTINED',
        orderKey,
        reason: `The escrow kept ${amount}, and the signed division of the fees cannot be read from its funding call`,
      });
    const total = signed.logisticsFee + signed.platformFees;
    if (amount > total || (isRelease && amount !== total))
      throw new Error('Order escrow V2 fees differ from the signed agreement');
    if (amount < total)
      return found(amount, {
        disposition: 'QUARANTINED',
        orderKey,
        reason: `The escrow kept ${amount} of ${total} signed fees, and no approved rule says which component was kept`,
      });
    return found(amount, { disposition: 'BOOKED', orderKey, components: componentsOf(signed) });
  }

  /** Fees the escrow owes to Treasury at one block. */
  async readOutstandingFees(blockNumber: number): Promise<bigint> {
    const result = await this.chain.call({
      to: this.deployment.escrowAddress,
      data: escrowAbi.encodeFunctionData('treasuryAccrued'),
      blockTag: blockNumber,
    });
    return escrowAbi.decodeFunctionResult('treasuryAccrued', result)[0];
  }

  /** Where the chain itself has the fee events of a closed block range. */
  async findFeeEvents(
    fromBlock: number,
    toBlock: number,
  ): Promise<Array<Omit<OrderV2EventLocation, 'eventName'>>> {
    const found: Array<Omit<OrderV2EventLocation, 'eventName'>> = [];
    if (fromBlock <= this.deployment.deploymentBlock) await this.requireDeployment();
    let from = Math.max(fromBlock, this.deployment.deploymentBlock);
    for (; from <= toBlock; from += LOG_RANGE_BLOCKS) {
      const logs = await this.chain.getLogs({
        address: this.deployment.escrowAddress,
        topics: [FEE_TOPICS],
        fromBlock: from,
        toBlock: Math.min(from + LOG_RANGE_BLOCKS - 1, toBlock),
      });
      found.push(
        ...logs.map(({ transactionHash, blockNumber, index }) => ({
          txHash: transactionHash,
          blockNumber,
          logIndex: index,
        })),
      );
    }
    return found;
  }

  /** A start after the real deployment would hide the first events. */
  private async requireDeployment(): Promise<void> {
    const { escrowAddress, deploymentBlock } = this.deployment;
    const [before, at] = await Promise.all([
      deploymentBlock === 0 ? '0x' : this.chain.getCode(escrowAddress, deploymentBlock - 1),
      this.chain.getCode(escrowAddress, deploymentBlock),
    ]);
    if (before !== '0x' || at === '0x')
      throw new Error('Order escrow V2 was not deployed in the given block');
  }

  private async readLog(location: OrderV2EventLocation) {
    const [receipt, block] = await Promise.all([
      this.chain.getTransactionReceipt(location.txHash),
      this.chain.getBlock(location.blockNumber),
    ]);
    const blockHash = normalizeBlockHash(block?.hash);
    const log = receipt?.logs?.find(({ index }) => index === location.logIndex);
    if (
      !receipt ||
      !block ||
      !blockHash ||
      !log ||
      receipt.status !== 1 ||
      Number(receipt.blockNumber) !== location.blockNumber ||
      normalizeBlockHash(receipt.blockHash) !== blockHash ||
      log.address?.toLowerCase() !== this.deployment.escrowAddress
    )
      throw new Error('Order escrow V2 event is not in the finalized chain where it was indexed');
    const event = parse(log);
    if (event?.name !== location.eventName)
      throw new Error('Order escrow V2 event on the chain differs from the indexed one');
    return { event, log, blockHash, occurredAt: new Date(block.timestamp * 1000) };
  }

  /** Null when the order is genuine, but was funded in a way that does not show the signed fees. */
  private async readSignedFees(orderKey: string, earnedAtBlock: number) {
    const location = await this.findFunding(orderKey);
    const { event } = await this.readLog(location);
    const transaction = await this.chain.getTransaction(location.txHash);
    if (
      event.name !== 'OrderFunded' ||
      String(event.args.key).toLowerCase() !== orderKey ||
      location.blockNumber > earnedAtBlock ||
      !transaction
    )
      throw new Error('Order escrow V2 funding transaction does not belong to this order');
    // A relayer can be a contract that calls the escrow inside its own transaction.
    if (transaction.to?.toLowerCase() !== this.deployment.escrowAddress) return null;
    // Another version of the escrow has another selector. Its terms are not read with this ABI.
    const call = escrowAbi.parseTransaction({ data: transaction.data });
    if (call?.name !== 'fundOrder')
      throw new Error('Order escrow V2 funding call is not supported by this version');
    const agreement = call.args[0];
    const terms = {
      orderKey,
      revision: agreement.revision as bigint,
      buyer: agreement.buyer as string,
      supplier: agreement.supplier as string,
      ricardianHash: agreement.ricardianHash as string,
      policyHash: agreement.policyHash as string,
      total: agreement.total as bigint,
      logisticsFee: agreement.logisticsFee as bigint,
      platformFees: agreement.platformFees as bigint,
      firstTranche: agreement.firstTranche as bigint,
      finalTranche: agreement.finalTranche as bigint,
    };
    const digest = hashOrderFundingV2(
      {
        chainId: BigInt(this.deployment.chainId),
        escrow: this.deployment.escrowAddress,
        asset: this.deployment.usdcAddress,
      },
      terms,
    );
    if (digest !== String(event.args.agreement).toLowerCase())
      throw new Error('Order escrow V2 funding call differs from the agreement on the chain');
    return terms;
  }
}

function parse(log: SettlementLog) {
  return escrowAbi.parseLog({ topics: [...(log.topics ?? [])], data: log.data ?? '0x' });
}

function componentsOf(signed: {
  logisticsFee: bigint;
  platformFees: bigint;
}): OrderV2FeeComponent[] {
  const { platformFeeNetAmount, settlementSupportFeeAmount } = splitPlatformFeeComponents(
    signed.platformFees,
  );
  const platform = { grossPlatformFeesAmount: signed.platformFees.toString() };
  const components: Array<[TreasuryComponent, bigint, Record<string, string>]> = [
    ['LOGISTICS', signed.logisticsFee, {}],
    [
      'PLATFORM_FEE',
      platformFeeNetAmount,
      { ...platform, settlementSupportFeeAmount: settlementSupportFeeAmount.toString() },
    ],
    [
      'SETTLEMENT_SUPPORT_FEE',
      settlementSupportFeeAmount,
      { ...platform, platformFeeNetAmount: platformFeeNetAmount.toString() },
    ],
  ];
  return components
    .filter(([, amount]) => amount > 0n)
    .map(([componentType, amount, metadata]) => ({
      componentType,
      amountRaw: amount.toString(),
      metadata,
    }));
}
