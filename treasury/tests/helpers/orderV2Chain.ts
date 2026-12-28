/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A finalized chain with one Order Escrow V2. Logs and calls are encoded with the real ABI, so the code under
 * test decodes what the contract would really have produced.
 */
import { OrderEscrowV2__factory, hashOrderFundingV2 } from '@agroasys/sdk';
import { id, keccak256, toBeHex } from 'ethers';
import type { OrderV2ChainReader } from '../../src/core/orderV2Fees';
import type { OrderV2EventLocation } from '../../src/indexer/orderV2Client';

const abi = OrderEscrowV2__factory.createInterface();
const address = (byte: string) => `0x${byte.repeat(20)}`;
const CODE = '0x60';
export const DEPLOYMENT = {
  chainId: 84532,
  escrowAddress: address('e2'),
  usdcAddress: address('cc'),
  codehash: keccak256(CODE),
  deploymentBlock: 5,
};
const BUYER = address('b1');
const SUPPLIER = address('51');
const blockHash = (number: number, fork: string) => id(`${fork}:${number}`);

type Event = OrderV2EventLocation & { orderKey: string | null };
type Fees = { logisticsFee: bigint; platformFees: bigint };

export class OrderV2Chain implements OrderV2ChainReader {
  readonly events: Event[] = [];
  readonly logRanges: Array<[number, number]> = [];
  private readonly transactions = new Map<string, { to: string; data: string; logs: object[] }>();
  private readonly accruals: Array<{ blockNumber: number; amount: bigint }> = [];
  private readonly forks = new Map<number, string>();

  fund(
    orderKey: string,
    blockNumber: number,
    fees: Fees,
    change: { digest?: string; data?: string; to?: string } = {},
  ) {
    const principal = 995_000_000n;
    const agreement = {
      orderId: id(`marketplace ${orderKey}`),
      revision: 1n,
      buyer: BUYER,
      supplier: SUPPLIER,
      ricardianHash: id('contract'),
      policyHash: id('policy'),
      total: principal + fees.logisticsFee + fees.platformFees,
      ...fees,
      firstTranche: 595_000_000n,
      finalTranche: 400_000_000n,
    };
    const digest = hashOrderFundingV2(
      {
        chainId: BigInt(DEPLOYMENT.chainId),
        escrow: DEPLOYMENT.escrowAddress,
        asset: DEPLOYMENT.usdcAddress,
      },
      { ...agreement, orderKey },
    );
    const policy = abi
      .getFunction('fundOrder')
      .inputs[1].components!.map(({ type }) =>
        type === 'bool' ? true : type === 'bytes32' ? id('evidence') : 1n,
      );
    const signature = {
      validAfter: 0n,
      validBefore: 1n,
      nonce: id('n'),
      v: 27,
      r: id('r'),
      s: id('s'),
    };
    const data = abi.encodeFunctionData('fundOrder', [
      agreement,
      policy as never,
      '0x',
      '0x',
      signature,
    ]);
    this.add(
      'OrderFunded',
      [orderKey, change.digest ?? digest, agreement.policyHash, agreement.total],
      blockNumber,
      orderKey,
      change.data ?? data,
      change.to,
    );
  }

  releaseOrigin(orderKey: string, blockNumber: number, fees: bigint) {
    this.accruals.push({ blockNumber, amount: fees });
    return this.add(
      'OriginReleased',
      [orderKey, SUPPLIER, 595_000_000n, fees, id('evidence'), 1n],
      blockNumber,
      orderKey,
    );
  }

  refund(orderKey: string, blockNumber: number, feesKept: bigint) {
    this.accruals.push({ blockNumber, amount: feesKept });
    return this.add(
      'UnperformedOrderRefunded',
      [orderKey, BUYER, 1n, feesKept, id('evidence')],
      blockNumber,
      orderKey,
    );
  }

  settle(orderKey: string, blockNumber: number, feesKept: bigint) {
    this.accruals.push({ blockNumber, amount: feesKept });
    return this.add('DisputeSettled', [orderKey, 1n, 1n, feesKept, id('r')], blockNumber, orderKey);
  }

  sweep(batch: string, blockNumber: number, amount: bigint) {
    this.accruals.push({ blockNumber, amount: -amount });
    return this.add('TreasurySwept', [batch, address('77'), amount], blockNumber, null);
  }

  /** The block was replaced by another one with the same transactions. */
  replaceBlock(blockNumber: number) {
    this.forks.set(blockNumber, 'other');
  }

  private add(
    eventName: string,
    values: unknown[],
    blockNumber: number,
    orderKey: string | null,
    data = '0x',
    to = DEPLOYMENT.escrowAddress,
  ): Event {
    const logIndex = this.events.filter((event) => event.blockNumber === blockNumber).length;
    const txHash = id(`${blockNumber}:${logIndex}`);
    const log = abi.encodeEventLog(eventName as 'OrderFunded', values as never);
    this.transactions.set(txHash, {
      to,
      data,
      logs: [{ ...log, address: DEPLOYMENT.escrowAddress, index: logIndex }],
    });
    const event = { eventName, txHash, blockNumber, logIndex, orderKey };
    this.events.push(event);
    return event;
  }

  async getBlock(number: number) {
    return {
      number,
      hash: blockHash(number, this.forks.get(number) ?? 'main'),
      timestamp: 1_800_000_000 + number,
    };
  }

  /** A node without old state can call every early block empty. */
  oldestState = DEPLOYMENT.deploymentBlock;

  code = CODE;

  async getCode(_address: string, blockTag: number) {
    return blockTag < this.oldestState ? '0x' : this.code;
  }

  async getLogs(filter: { fromBlock: number; toBlock: number; topics: string[][] }) {
    const { fromBlock, toBlock, topics } = filter;
    this.logRanges.push([fromBlock, toBlock]);
    return this.events
      .filter(({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= toBlock)
      .filter(({ eventName }) =>
        topics[0].includes(abi.getEvent(eventName as 'OrderFunded').topicHash),
      )
      .map(({ txHash, blockNumber, logIndex }) => ({
        transactionHash: txHash,
        blockNumber,
        index: logIndex,
      }));
  }

  async getTransactionReceipt(txHash: string) {
    const event = this.events.find((candidate) => candidate.txHash === txHash);
    if (!event) return null;
    const { hash } = await this.getBlock(event.blockNumber);
    const { logs } = this.transactions.get(txHash)!;
    return { blockNumber: event.blockNumber, blockHash: hash, status: 1, logs: logs as never };
  }

  async getTransaction(txHash: string) {
    return this.transactions.get(txHash) ?? null;
  }

  async call({ blockTag }: { blockTag: number }) {
    const accrued = this.accruals
      .filter(({ blockNumber }) => blockNumber <= blockTag)
      .reduce((sum, { amount }) => sum + amount, 0n);
    return toBeHex(accrued, 32);
  }
}

/** The indexer of that escrow. `hide` makes it miss transactions. */
export function indexerOf(chain: OrderV2Chain, options: { hide?: string[] } = {}) {
  const visible = () => chain.events.filter(({ txHash }) => !options.hide?.includes(txHash));
  return {
    fetchProcessedBlock: async () => 10_000,
    fetchFunding: async (orderKey: string) => {
      const found = visible().find(
        (event) => event.eventName === 'OrderFunded' && event.orderKey === orderKey,
      );
      if (!found) throw new Error('no funding');
      return found;
    },
    fetchFeeEvents: async (page: {
      after: { blockNumber: number; logIndex: number };
      toBlock: number;
      limit: number;
    }) =>
      visible()
        .filter(
          ({ eventName, blockNumber, logIndex }) =>
            eventName !== 'OrderFunded' &&
            blockNumber <= page.toBlock &&
            (blockNumber > page.after.blockNumber ||
              (blockNumber === page.after.blockNumber && logIndex > page.after.logIndex)),
        )
        .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
        .slice(0, page.limit),
  };
}
