/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Books the fees of Order Escrow V2 up to one finalized block. It has its own cursor, because version 1 and
 * version 2 are different contracts with different indexers.
 */
import { config } from '../config';
import {
  listStandingOrderV2FeeEvents,
  recordOrderV2FeeEvent,
  recordOrderV2FeeEventOrphaned,
  sumOrderV2OutstandingFees,
} from '../database/queries';
import type { StandingOrderV2FeeEvent } from '../database/queries/orderV2Fees';
import { Logger } from '../utils/logger';
import type { ChainCanonicalityVerifier } from './chainCanonicality';
import type { OrderV2EventLocation, OrderV2IndexerClient } from '../indexer/orderV2Client';
import type { OrderV2Deployment, OrderV2FeeReader } from './orderV2Fees';

export interface OrderV2IngestionWindow {
  fetched: number;
  inserted: number;
  nextBlockNumber: number;
}

export class OrderV2FeeIngestion {
  constructor(
    private readonly deployment: OrderV2Deployment,
    private readonly indexer: Pick<OrderV2IndexerClient, 'fetchFeeEvents'>,
    private readonly reader: Pick<
      OrderV2FeeReader,
      'requireReviewedCode' | 'read' | 'readBlockHash' | 'readOutstandingFees' | 'findFeeEvents'
    >,
  ) {}

  /**
   * Takes recorded events out of the books that a reorganization took off the chain, and moves the cursor back to
   * them. Every block names the one before it, so one newest event that is still there proves all earlier ones that
   * were recorded before the chain changed.
   */
  async orphanMovedEvents(
    verifier: Pick<ChainCanonicalityVerifier, 'verify'>,
    stableBlockNumber: number,
  ): Promise<void> {
    for (;;) {
      const [newest] = await listStandingOrderV2FeeEvents(this.deployment, 1);
      if (!newest || !(await this.orphanIfMoved(newest, verifier, stableBlockNumber))) return;
    }
  }

  /**
   * The same for every recorded event. Needed after a run that failed: when the chain changes during a run, an event
   * of the new chain can stand in front of older ones that are gone.
   */
  async orphanEveryMovedEvent(
    verifier: Pick<ChainCanonicalityVerifier, 'verify'>,
    stableBlockNumber: number,
  ): Promise<void> {
    for (const event of await listStandingOrderV2FeeEvents(this.deployment, null))
      await this.orphanIfMoved(event, verifier, stableBlockNumber);
  }

  private async orphanIfMoved(
    event: StandingOrderV2FeeEvent,
    verifier: Pick<ChainCanonicalityVerifier, 'verify'>,
    stableBlockNumber: number,
  ): Promise<boolean> {
    if ((await this.reader.readBlockHash(event.blockNumber)) === event.blockHash) return false;
    const verdict = await verifier.verify(event, stableBlockNumber);
    if (verdict.state !== 'ORPHANED')
      throw new Error(
        `The settlement RPC gives different answers about the block of order escrow V2 fee event ${event.id}`,
      );
    await recordOrderV2FeeEventOrphaned({
      feeEventId: event.id,
      verdict,
      actor: 'treasury-ingestion',
    });
    Logger.error('Order escrow V2 fee event orphaned by chain reorganization', {
      feeEventId: event.id,
      mismatchReason: verdict.reason,
      expectedBlockHash: verdict.expectedBlockHash,
      observedBlockHash: verdict.observedBlockHash,
      reorgDepth: verdict.depth,
      stableBlockNumber,
    });
    return true;
  }

  /**
   * An event that cannot be proven stops the run with an error and leaves the cursor where it was. Events that
   * were already stored are recognised when the same blocks are read again.
   */
  async ingest(fromBlock: number, toBlock: number): Promise<OrderV2IngestionWindow> {
    await this.reader.requireReviewedCode(toBlock);
    let fetched = 0;
    let inserted = 0;
    let after = { blockNumber: fromBlock, logIndex: -1 };
    const indexed: OrderV2EventLocation[] = [];
    while (fromBlock <= toBlock) {
      const page = await this.indexer.fetchFeeEvents({
        after,
        toBlock,
        limit: config.ingestBatchSize,
      });
      for (const location of page) {
        requireNext(after, location, toBlock);
        const event = await this.reader.read(location);
        if (event) inserted += await recordOrderV2FeeEvent(this.deployment, event);
        indexed.push(location);
        after = { blockNumber: location.blockNumber, logIndex: location.logIndex };
        fetched += 1;
      }
      if (page.length < config.ingestBatchSize) {
        await this.requireSameEvents(indexed, fromBlock, toBlock);
        await this.requireCompleteFees(toBlock);
        return { fetched, inserted, nextBlockNumber: toBlock + 1 };
      }
      // A block is read whole or read again, so the run never stops inside its first one.
      if (fetched >= config.ingestMaxEvents && after.blockNumber !== fromBlock) {
        await this.requireSameEvents(indexed, fromBlock, after.blockNumber - 1);
        return { fetched, inserted, nextBlockNumber: after.blockNumber };
      }
    }
    return { fetched, inserted, nextBlockNumber: fromBlock };
  }

  /** The indexer only says where to look, so it must name every fee event that the chain has in these blocks. */
  private async requireSameEvents(
    indexed: OrderV2EventLocation[],
    fromBlock: number,
    toBlock: number,
  ): Promise<void> {
    const position = ({ blockNumber, logIndex, txHash }: Omit<OrderV2EventLocation, 'eventName'>) =>
      `${blockNumber}:${logIndex}:${txHash.toLowerCase()}`;
    const onChain = new Set((await this.reader.findFeeEvents(fromBlock, toBlock)).map(position));
    const named = indexed.filter(({ blockNumber }) => blockNumber <= toBlock).map(position);
    if (named.length !== onChain.size || named.some((event) => !onChain.has(event)))
      throw new Error(
        `Order escrow V2 indexer does not report the same fee events as the chain in blocks ${fromBlock} to ${toBlock}`,
      );
  }

  /**
   * An earlier window can also have lost an event. The escrow itself says how many fees it still holds, so all
   * recorded events together must explain exactly that amount.
   */
  private async requireCompleteFees(blockNumber: number): Promise<void> {
    const [onChain, recorded] = await Promise.all([
      this.reader.readOutstandingFees(blockNumber),
      sumOrderV2OutstandingFees(this.deployment, blockNumber),
    ]);
    if (onChain !== recorded)
      throw new Error(
        `Order escrow V2 holds ${onChain} in fees at block ${blockNumber}, but the recorded events explain ${recorded}`,
      );
  }
}

function requireNext(
  after: { blockNumber: number; logIndex: number },
  next: OrderV2EventLocation,
  toBlock: number,
) {
  if (
    next.blockNumber > toBlock ||
    next.blockNumber < after.blockNumber ||
    (next.blockNumber === after.blockNumber && next.logIndex <= after.logIndex)
  )
    throw new Error('Order escrow V2 indexer returned events outside the requested order');
}
