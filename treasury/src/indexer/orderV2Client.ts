/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Finds Order Escrow V2 events in the indexer of that deployment. The indexer only says where to look: every
 * amount is read again from the chain.
 */
import { config } from '../config';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';

export interface OrderV2EventLocation {
  eventName: string;
  txHash: string;
  blockNumber: number;
  logIndex: number;
}

/** Every event that changes the fees held by the escrow. */
export const ORDER_V2_FEE_EVENTS = [
  'OriginReleased',
  'UnperformedOrderRefunded',
  'DisputeSettled',
  'TreasurySwept',
];

const PROGRESS = `query OrderV2Progress {
  overviewSnapshots(limit: 1, orderBy: lastProcessedBlock_DESC) { lastProcessedBlock }
}`;
// The position after the last row, never an offset, so a page cannot skip or repeat an event.
const FEE_EVENTS = `query OrderV2FeeEvents(
  $chainId: String!, $escrow: String!, $names: [String!]!, $block: Int!, $logIndex: Int!, $toBlock: Int!, $limit: Int!
) {
  orderEscrowV2Events(
    where: {
      chainId_eq: $chainId, escrowAddress_eq: $escrow, eventName_in: $names
      blockNumber_eq: $block, logIndex_gt: $logIndex
      OR: {
        chainId_eq: $chainId, escrowAddress_eq: $escrow, eventName_in: $names
        blockNumber_gt: $block, blockNumber_lte: $toBlock
      }
    }
    orderBy: [blockNumber_ASC, logIndex_ASC]
    limit: $limit
  ) { eventName txHash blockNumber logIndex }
}`;
const FUNDING = `query OrderV2Funding($chainId: String!, $escrow: String!, $orderKey: String!) {
  orderEscrowV2Events(
    where: {
      chainId_eq: $chainId, escrowAddress_eq: $escrow, eventName_eq: "OrderFunded", orderKey_eq: $orderKey
    }
    limit: 2
  ) { eventName txHash blockNumber logIndex }
}`;

function readLocation(row: unknown): OrderV2EventLocation {
  const { eventName, txHash, blockNumber, logIndex } = (row ?? {}) as Record<string, unknown>;
  if (
    typeof eventName !== 'string' ||
    typeof txHash !== 'string' ||
    !/^0x[0-9a-f]{64}$/.test(txHash) ||
    !Number.isSafeInteger(blockNumber) ||
    !Number.isSafeInteger(logIndex)
  )
    throw new Error('Order escrow V2 indexer returned an event without a chain position');
  return { eventName, txHash, blockNumber: blockNumber as number, logIndex: logIndex as number };
}

export class OrderV2IndexerClient {
  constructor(
    private readonly graphqlUrl: string,
    private readonly deployment: { chainId: number; escrowAddress: string },
  ) {}

  async fetchProcessedBlock(): Promise<number | null> {
    const data = await this.query(PROGRESS, {});
    const [snapshot] = this.rows(data.overviewSnapshots);
    const height = (snapshot as { lastProcessedBlock?: unknown } | undefined)?.lastProcessedBlock;
    return typeof height === 'string' && /^\d+$/.test(height) ? Number(height) : null;
  }

  async fetchFeeEvents(page: {
    after: { blockNumber: number; logIndex: number };
    toBlock: number;
    limit: number;
  }): Promise<OrderV2EventLocation[]> {
    const data = await this.query(FEE_EVENTS, {
      ...this.scope(),
      names: ORDER_V2_FEE_EVENTS,
      block: page.after.blockNumber,
      logIndex: page.after.logIndex,
      toBlock: page.toBlock,
      limit: page.limit,
    });
    return this.rows(data.orderEscrowV2Events).map(readLocation);
  }

  async fetchFunding(orderKey: string): Promise<OrderV2EventLocation> {
    const data = await this.query(FUNDING, { ...this.scope(), orderKey });
    const found = this.rows(data.orderEscrowV2Events).map(readLocation);
    if (found.length !== 1)
      throw new Error(`Order escrow V2 indexer has ${found.length} funding events for one order`);
    return found[0];
  }

  private scope() {
    return { chainId: String(this.deployment.chainId), escrow: this.deployment.escrowAddress };
  }

  private rows(value: unknown): unknown[] {
    if (!Array.isArray(value)) throw new Error('Order escrow V2 indexer returned no result list');
    return value;
  }

  private async query(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await fetchWithTimeout(
      this.graphqlUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      },
      config.indexerGraphqlRequestTimeoutMs,
    );
    if (!response.ok) throw new Error(`Order escrow V2 indexer request failed: ${response.status}`);
    const body = (await response.json()) as {
      data?: Record<string, unknown>;
      errors?: Array<{ message: string }>;
    };
    if (body.errors?.length || !body.data)
      throw new Error(
        `Order escrow V2 indexer errors: ${body.errors?.map(({ message }) => message).join('; ') ?? 'no data'}`,
      );
    return body.data;
  }
}
