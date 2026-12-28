/** SPDX-License-Identifier: Apache-2.0 */
import { createServer, type Server } from 'node:http';
import { keccak256 } from 'ethers';
import {
  collectDeploymentEvidence,
  type DeploymentScope,
} from '../../../reconciliation/src/core/orderEscrowV2Coverage';
import { readDeployment } from '../../../reconciliation/src/order-v2-coverage-cli';
import { connectWitnesses } from '../../../reconciliation/src/order-v2-inputs';
import { reviewAllOrders } from '../../../reconciliation/src/orderV2DeploymentReview';
import type { OrderChain } from '../../../oracle/tests/helpers/orderChain';

async function serve(answer: (body: string) => unknown): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => (body += part));
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(answer(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, server };
}

/**
 * The review of a whole deployment with the real reconciliation code and two connections to the real chain. The
 * indexer is controlled: it repeats the events of the chain, because its own suites prove what it stores.
 */
export async function reviewDeployment(chain: OrderChain, bindings: Record<string, unknown>) {
  const { provider } = chain;
  const escrow = chain.escrowAddress.toLowerCase();
  const governanceSource = (await chain.escrow.governanceSource()).toLowerCase();
  const block = (await provider.getBlock('finalized'))!;
  const checkpoint = { number: block.number, hash: block.hash!.toLowerCase() };
  let deploymentBlock = 1;
  while ((await provider.getCode(escrow, deploymentBlock)) === '0x') deploymentBlock += 1;
  const scope: DeploymentScope = {
    chainId: BigInt(chain.deployment.chainId),
    escrow,
    asset: chain.tokenAddress.toLowerCase(),
    codehash: keccak256(await provider.getCode(escrow)),
    governanceSource,
    governanceCodehash: keccak256(await provider.getCode(governanceSource)),
    logRange: 10_000,
    deploymentBlock,
    checkpoint,
  };
  const { events, totalProtected, treasuryAccrued } = await collectDeploymentEvidence(
    provider,
    scope,
  );
  const graphql = await serve((body) => {
    const {
      block: from,
      logIndex,
      limit,
    } = (JSON.parse(body) as { variables: Record<string, number> }).variables;
    const rest = events.filter(
      (row) => row.blockNumber > from! || (row.blockNumber === from && row.logIndex >= logIndex!),
    );
    return { data: { orderEscrowV2Events: rest.slice(0, limit) } };
  });
  const coverage = await serve(() => ({
    ready: true,
    checkpoint: {
      protocolVersion: 'order_v2',
      escrowAddress: escrow,
      chainId: String(scope.chainId),
      blockNumber: String(checkpoint.number),
      blockHash: checkpoint.hash,
    },
  }));
  const input = readDeployment(
    Object.entries({
      rpc: `http://127.0.0.1:${chain.port}`,
      'witness-rpc': `http://localhost:${chain.port}`,
      graphql: graphql.url,
      coverage: coverage.url,
      chain: String(scope.chainId),
      escrow,
      asset: scope.asset,
      'code-hash': scope.codehash,
      'governance-source': governanceSource,
      'governance-code-hash': scope.governanceCodehash,
      'deployment-block': String(deploymentBlock),
    }).flatMap(([name, value]) => [`--${name}`, value]),
  );
  const providers = connectWitnesses(input.endpoints, scope.chainId);
  const contained: string[] = [];
  try {
    const { orders, coverageComplete } = await reviewAllOrders(
      providers,
      input,
      bindings,
      {
        contain: async ({ orderKey }) => {
          contained.push(orderKey);
          return { incident_reference: 'RECON-20261228-0A1B2C3D' } as never;
        },
        recordClean: async () => null,
        recordPause: async () => null,
      },
      () => {},
    );
    const results = Object.fromEntries(orders.map(({ orderKey, result }) => [orderKey, result]));
    return { coverageComplete, results, contained, totalProtected, treasuryAccrued };
  } finally {
    for (const one of providers) one.destroy();
    for (const { server } of [graphql, coverage]) {
      server.closeAllConnections();
      server.close();
    }
  }
}
