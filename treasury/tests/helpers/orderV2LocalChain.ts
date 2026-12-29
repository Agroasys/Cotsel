/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { OrderEscrowV2__factory } from '@agroasys/sdk';
import type { OrderChain } from '../../../oracle/tests/helpers/orderChain';

/** The real fee ingestion on this local chain. Only the indexer is replaced, by the logs of the chain itself. */
async function accountingOf(chain: OrderChain) {
  // Loaded late: these modules read the configuration of the test database.
  const { OrderV2FeeIngestion } = await import('../../src/core/orderV2FeeIngestion');
  const { ORDER_V2_FEE_EVENTS } = await import('../../src/indexer/orderV2Client');
  const { OrderV2FeeReader } = await import('../../src/core/orderV2Fees');
  const deployment = {
    chainId: chain.deployment.chainId,
    escrowAddress: chain.escrowAddress.toLowerCase(),
    usdcAddress: chain.tokenAddress.toLowerCase(),
    codehash: chain.codehash,
    deploymentBlock: 0,
  };
  while ((await chain.provider.getCode(chain.escrowAddress, deployment.deploymentBlock)) === '0x')
    deployment.deploymentBlock += 1;
  const abi = OrderEscrowV2__factory.createInterface();
  /** What the indexer would find: the position of each event and nothing about its amounts. */
  const find = async (toBlock: number, names: string[]) =>
    (await chain.provider.getLogs({ address: chain.escrowAddress, fromBlock: 0, toBlock })).flatMap(
      (log) => {
        const event = abi.parseLog(log);
        if (!event || !names.includes(event.name)) return [];
        return [
          {
            eventName: event.name,
            orderKey: event.args[0] as string,
            txHash: log.transactionHash,
            blockNumber: log.blockNumber,
            logIndex: log.index,
          },
        ];
      },
    );
  const reader = new OrderV2FeeReader(chain.provider, deployment, async (orderKey) => {
    const finalized = (await chain.provider.getBlock('finalized'))!.number;
    return (await find(finalized, ['OrderFunded'])).find((event) => event.orderKey === orderKey)!;
  });
  const ingestion = new OrderV2FeeIngestion(
    deployment,
    {
      fetchFeeEvents: async ({ after, toBlock }) =>
        (await find(toBlock, ORDER_V2_FEE_EVENTS)).filter(
          (event) =>
            event.blockNumber > after.blockNumber ||
            (event.blockNumber === after.blockNumber && event.logIndex > after.logIndex),
        ),
    },
    reader,
  );
  return { ingestion, deployment, reader };
}

/** Reads the fees of the escrow on this local chain into the configured database, up to the final block. */
export async function ingestionOf(chain: OrderChain) {
  const { ingestion } = await accountingOf(chain);
  return async () => ingestion.ingest(0, (await chain.provider.getBlock('finalized'))!.number);
}

/** One run of the version 2 worker, with its cursor and its check for a reorganized chain. */
export async function ingestionRunsOf(chain: OrderChain) {
  const { TreasuryIngestionService } = await import('../../src/core/ingestion');
  const { ChainCanonicalityVerifier } = await import('../../src/core/chainCanonicality');
  const { ingestion } = await accountingOf(chain);
  const service = new TreasuryIngestionService({
    verifier: new ChainCanonicalityVerifier({ provider: chain.provider }),
    orderV2: {
      indexer: { fetchProcessedBlock: () => chain.provider.getBlockNumber() },
      ingestion,
    },
  });
  return () => service.ingestOnce('V2');
}

/** Resolutions and batch matching with the chain itself as both independent RPC witnesses. */
export async function resolutionsOf(chain: OrderChain) {
  const { FinalizedTransactionVerifier } = await import('../../src/core/finalizedTransaction');
  const { OrderV2ResolutionService } = await import('../../src/core/orderV2Resolutions');
  const { SweepExecutionMatcherService } = await import('../../src/core/sweepExecutionMatcher');
  const { reader, deployment } = await accountingOf(chain);
  const { chainId, escrowAddress, usdcAddress } = deployment;
  const verifier = new FinalizedTransactionVerifier({
    witnesses: ['a', 'b'].map((name) => ({ id: name.repeat(64), provider: chain.provider })),
    rail: { chainId, escrowAddress, usdcAddress, protocol: 'order_v2' },
  });
  return {
    deployment,
    resolutions: new OrderV2ResolutionService(reader, verifier),
    matcher: new SweepExecutionMatcherService({
      indexerClient: { fetchTreasuryClaimEventByTxHash: async () => null },
      orderV2Verifier: verifier,
    }),
  };
}
