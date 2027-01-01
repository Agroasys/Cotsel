/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A chain with order escrow V2 fees that a test can move to other blocks. The worker, the ingestion and everything
 * behind them are the real ones.
 */
import type { TreasuryIngestionService } from '../../src/core/ingestion';

export const word = (digit: string) => `0x${digit.repeat(64)}`;
export const HEAD = 2000;
type ServiceDependencies = NonNullable<ConstructorParameters<typeof TreasuryIngestionService>[0]>;

interface ChainFee {
  orderKey: string;
  block: number;
  hash: string;
  amount: string;
  logIndex: number;
  isQuarantined: boolean;
}

export class MovingChain {
  /** How far the indexer came. */
  indexed = HEAD;
  finalized = HEAD;
  readonly fees: ChainFee[] = [];
  /** Runs once in the next run of the worker, after it checked its recorded events and before it reads. */
  duringRun?: () => void;

  constructor(private readonly escrowAddress: string) {}

  add(orderKey: string, block: number, amount: string, isQuarantined = false): void {
    const logIndex = this.fees.length + 1;
    this.fees.push({ orderKey, block, hash: word('f'), amount, logIndex, isQuarantined });
  }

  /** The block of the fee is replaced, and its transaction is in no other one. */
  remove(orderKey: string): void {
    this.fees.splice(
      this.fees.findIndex((fee) => fee.orderKey === orderKey),
      1,
    );
  }

  /** The block of the fee is replaced, and its transaction is now in another one. */
  move(orderKey: string, block: number): void {
    Object.assign(
      this.fees.find((fee) => fee.orderKey === orderKey)!,
      { block, hash: word('8') },
    );
  }

  private between(from: number, to: number): ChainFee[] {
    return this.fees
      .filter(({ block }) => block >= from && block <= to)
      .sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  }

  /** One run of the worker. A failed run gives its error. */
  async read(): Promise<string> {
    const { TreasuryIngestionService: Service } = await import('../../src/core/ingestion');
    const { OrderV2FeeIngestion } = await import('../../src/core/orderV2FeeIngestion');
    const { TreasuryIngestionWorker } = await import('../../src/core/ingestionWorker');
    const locate = ({ block, logIndex }: ChainFee) => ({
      blockNumber: block,
      logIndex,
      txHash: word('c'),
      eventName: 'OriginReleased',
    });
    const indexer = {
      fetchFeeEvents: async ({ after, toBlock, limit }: never) =>
        this.between(0, Math.min(toBlock, this.indexed))
          .map(locate)
          .filter(
            (fee) =>
              fee.blockNumber > (after as { blockNumber: number }).blockNumber ||
              (fee.blockNumber === (after as { blockNumber: number }).blockNumber &&
                fee.logIndex > (after as { logIndex: number }).logIndex),
          )
          .slice(0, limit),
    };
    const reader = {
      requireReviewedCode: async () => {
        const change = this.duringRun;
        this.duringRun = undefined;
        change?.();
      },
      readBlockHash: async (block: number) =>
        this.fees.find((fee) => fee.block === block)?.hash ?? word('9'),
      findFeeEvents: async (from: number, to: number) => this.between(from, to).map(locate),
      readOutstandingFees: async (block: number) =>
        this.between(0, block).reduce((sum, { amount }) => sum + BigInt(amount), 0n),
      read: async (at: { blockNumber: number; logIndex: number }) => {
        const fee = this.fees.find(
          ({ block, logIndex }) => block === at.blockNumber && logIndex === at.logIndex,
        )!;
        return {
          eventName: 'OriginReleased',
          effect: fee.isQuarantined
            ? { orderKey: fee.orderKey, disposition: 'QUARANTINED', reason: 'test' }
            : {
                orderKey: fee.orderKey,
                disposition: 'BOOKED',
                components: [
                  { componentType: 'PLATFORM_FEE', amountRaw: fee.amount, metadata: {} },
                ],
              },
          amountRaw: fee.amount,
          txHash: word('c'),
          logIndex: fee.logIndex,
          logIdentityHash: 'd'.repeat(64),
          blockNumber: fee.block,
          blockHash: fee.hash,
          occurredAt: new Date((1_800_000_000 + fee.block) * 1000),
        };
      },
    };
    const verifier = {
      resetCache() {},
      resolveStableHead: async () => ({ finalizedBlockNumber: this.finalized }),
      verify: async (event: { blockNumber: number; blockHash: string }) => ({
        state: 'ORPHANED',
        reason: 'BLOCK_HASH_MISMATCH',
        detail: 'moved',
        depth: 5,
        expectedBlockHash: event.blockHash,
        observedBlockHash: word('9'),
        observedBlockNumber: event.blockNumber,
        observedLogIndex: null,
        stableBlockNumber: this.finalized,
      }),
    } as unknown as ServiceDependencies['verifier'];
    const deployment = { chainId: 31337, escrowAddress: this.escrowAddress };
    const ingestion = new Service({
      verifier,
      orderV2: {
        indexer: { fetchProcessedBlock: async () => this.indexed },
        ingestion: new OrderV2FeeIngestion(deployment as never, indexer as never, reader as never),
      },
    });
    const run = await new TreasuryIngestionWorker({ ingestion, scopes: ['V2'] }).runOnce('CLI');
    return run.error ?? run.outcome;
  }
}
