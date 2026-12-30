import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { JsonRpcProvider } from 'ethers';
import {
  collectDeploymentEvidence,
  findCoverageGaps,
  orderEscrowEvents,
  type DeploymentEvent,
} from './core/orderEscrowV2Coverage';
import {
  ADDRESS,
  connectWitnesses,
  isIndexedEvent,
  readIndexerCheckpoint,
  requireValue,
  safeEndpoint,
  witnessEndpoints,
  WORD,
  describeError,
} from './order-v2-inputs';
import { fetchWithTimeout } from './utils/fetchWithTimeout';

const PAGE = 1000;
// Each page starts with the last row of the page before, never at an offset. Without that overlap a second row at
// the same position as the last one would be skipped.
const query = `query OrderEscrowEvents($chain: String!, $escrow: String!, $block: Int!, $logIndex: Int!, $height: Int!, $limit: Int!) {
  orderEscrowV2Events(
    where: {
      chainId_eq: $chain, escrowAddress_eq: $escrow, blockNumber_eq: $block, logIndex_gte: $logIndex
      OR: { chainId_eq: $chain, escrowAddress_eq: $escrow, blockNumber_gt: $block, blockNumber_lte: $height }
    }
    orderBy: [blockNumber_ASC, logIndex_ASC], limit: $limit
  ) {
    chainId escrowAddress orderKey eventName blockNumber blockHash txHash logIndex parameters
  }
}`;

async function readIndexedEvents(
  endpoint: URL,
  { chainId, escrow, height }: { chainId: bigint; escrow: string; height: number },
): Promise<DeploymentEvent[]> {
  const found: DeploymentEvent[] = [];
  for (;;) {
    const last = found[found.length - 1];
    const response = await fetchWithTimeout(
      endpoint.href,
      {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query,
          variables: {
            chain: String(chainId),
            escrow,
            block: last?.blockNumber ?? 0,
            logIndex: last?.logIndex ?? 0,
            height,
            limit: PAGE,
          },
        }),
      },
      10_000,
    );
    if (!response.ok) throw new Error('The events of the indexer are unavailable');
    const { data, errors } = ((await response.json()) ?? {}) as {
      data?: { orderEscrowV2Events?: unknown };
      errors?: unknown;
    };
    const rows = data?.orderEscrowV2Events;
    if (errors || !Array.isArray(rows) || rows.length > PAGE)
      throw new Error('The indexer returned an invalid page of events');
    const isLastPage = rows.length < PAGE;
    if (last && !isDeepStrictEqual(rows.shift(), last))
      throw new Error('The indexer returned an invalid or misplaced event');
    for (const row of rows as unknown[]) {
      const previous = found[found.length - 1];
      if (
        !isIndexedEvent(row, orderEscrowEvents) ||
        row.blockNumber > height ||
        (previous &&
          (row.blockNumber < previous.blockNumber ||
            (row.blockNumber === previous.blockNumber && row.logIndex <= previous.logIndex)))
      )
        throw new Error('The indexer returned an invalid or misplaced event');
      found.push(row);
    }
    if (isLastPage) return found;
  }
}

/** Which deployment to look at and where. The witnesses and the indexer are not contacted here. */
export function readDeployment(args: string[], { internalIndexer = false } = {}) {
  const { values } = parseArgs({
    args,
    options: {
      rpc: { type: 'string' },
      'witness-rpc': { type: 'string' },
      graphql: { type: 'string' },
      coverage: { type: 'string' },
      chain: { type: 'string' },
      escrow: { type: 'string' },
      asset: { type: 'string' },
      'code-hash': { type: 'string' },
      'governance-source': { type: 'string' },
      'governance-code-hash': { type: 'string' },
      'log-range': { type: 'string', default: '10000' },
      'deployment-block': { type: 'string' },
      'max-lag': { type: 'string', default: '900' },
    },
  });
  const required = (name: keyof typeof values, pattern: RegExp) =>
    requireValue(values[name]?.toLowerCase(), pattern, name);
  const chainId = BigInt(required('chain', /^[1-9][0-9]{0,15}$/));
  const escrow = required('escrow', ADDRESS);
  const deployment = {
    chainId,
    escrow,
    asset: required('asset', ADDRESS),
    codehash: required('code-hash', WORD),
    governanceSource: required('governance-source', ADDRESS),
    governanceCodehash: required('governance-code-hash', WORD),
    logRange: Number(required('log-range', /^[1-9][0-9]{0,5}$/)),
    deploymentBlock: Number(required('deployment-block', /^[1-9][0-9]{0,9}$/)),
  };
  const maxLag = Number(required('max-lag', /^[0-9]{1,6}$/));
  const endpoints = witnessEndpoints(values.rpc, values['witness-rpc']);
  return {
    deployment,
    maxLag,
    endpoints,
    graphql: safeEndpoint(values.graphql, 'graphql', internalIndexer),
    coverage: safeEndpoint(values.coverage, 'coverage', internalIndexer),
  };
}

/** Compares every event of the deployment on both witnesses with the indexer. */
export async function reviewDeployment(
  providers: JsonRpcProvider[],
  { deployment, maxLag, graphql, coverage }: ReturnType<typeof readDeployment>,
) {
  const { chainId, escrow } = deployment;
  const checkpoint = await readIndexerCheckpoint(coverage, { chainId, escrow });
  const indexed = await readIndexedEvents(graphql, { chainId, escrow, height: checkpoint.number });

  const evidence = await Promise.all(
    providers.map((provider) => collectDeploymentEvidence(provider, { ...deployment, checkpoint })),
  );
  // Two honest nodes can have a different final block, so it is not compared.
  const finalizedBlock = Math.max(...evidence.map((one) => one.finalizedBlock));
  const [first, second] = evidence.map(({ finalizedBlock: _own, ...rest }) => rest);
  if (!isDeepStrictEqual(first, second))
    throw new Error('The event history of the escrow differs between RPC witnesses');
  const { events, ...held } = first;
  const gaps = findCoverageGaps(events, indexed);
  // The indexer chose the checkpoint. Newer final blocks were not looked at.
  const unreviewedBlocks = finalizedBlock - checkpoint.number;
  const report = {
    complete:
      gaps.length === 0 && BigInt(held.unexplainedBalance) >= 0n && unreviewedBlocks <= maxLag,
    checkpoint,
    finalizedBlock,
    unreviewedBlocks,
    deploymentBlock: deployment.deploymentBlock,
    witnesses: 2,
    eventsOnChain: events.length,
    eventsIndexed: indexed.length,
    ...held,
    gaps,
  };
  return { report, events, indexed };
}

/**
 * Finds every order of one deployment from the chain, and what the indexer misses, invents or changed. It needs
 * no list of orders. It writes nothing: `reconcile:order-v2` reviews and contains a named order.
 */
export async function main(args: string[]) {
  const input = readDeployment(args);
  const providers = connectWitnesses(input.endpoints, input.deployment.chainId);
  try {
    return (await reviewDeployment(providers, input)).report;
  } finally {
    for (const provider of providers) provider.destroy();
  }
}

if (require.main === module)
  void main(process.argv.slice(2)).then(
    (report) => {
      process.stdout.write(JSON.stringify(report) + '\n');
      if (!report.complete) process.exitCode = 1;
    },
    (error: unknown) => {
      process.stderr.write(describeError(error) + '\n');
      process.exitCode = 1;
    },
  );
