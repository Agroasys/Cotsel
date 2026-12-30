/** SPDX-License-Identifier: Apache-2.0 */
import { config } from '../config';
import { OrderV2IndexerClient } from '../indexer/orderV2Client';
import { OrderV2FeeIngestion } from './orderV2FeeIngestion';
import { OrderV2FeeReader } from './orderV2Fees';
import type { createSettlementProvider } from './settlementProvider';

export interface OrderV2Accounting {
  indexer: Pick<OrderV2IndexerClient, 'fetchProcessedBlock'>;
  ingestion: Pick<OrderV2FeeIngestion, 'ingest' | 'orphanMovedEvents' | 'orphanEveryMovedEvent'>;
}

/** The configured order escrow V2 with its indexer and fee reader. Null when this Treasury has none. */
export function createOrderV2Rail(chain: ReturnType<typeof createSettlementProvider>) {
  const { orderEscrowV2, chainId, usdcAddress } = config;
  if (!orderEscrowV2) return null;
  if (!chain || !chainId || !usdcAddress)
    throw new Error('Order escrow V2 accounting requires the settlement chain');
  const { escrowAddress, codehash, deploymentBlock } = orderEscrowV2;
  const deployment = { chainId, escrowAddress, usdcAddress, codehash, deploymentBlock };
  const indexer = new OrderV2IndexerClient(orderEscrowV2.indexerGraphqlUrl, deployment);
  const reader = new OrderV2FeeReader(chain, deployment, (key) => indexer.fetchFunding(key));
  return { deployment, indexer, reader };
}

export function createOrderV2Accounting(
  chain: ReturnType<typeof createSettlementProvider>,
): OrderV2Accounting | null {
  const rail = createOrderV2Rail(chain);
  if (!rail) return null;
  const { deployment, indexer, reader } = rail;
  return { indexer, ingestion: new OrderV2FeeIngestion(deployment, indexer, reader) };
}
