import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { FetchRequest, JsonRpcProvider } from 'ethers';
import { fetchWithTimeout } from './utils/fetchWithTimeout';
import {
  isOrderPausedAt,
  orderFinancialEvents,
  type OriginalOrderFunding,
} from './core/orderEscrowV2Evidence';
import {
  OrderDiscrepancyError,
  reconcileOrderEscrowV2,
  type IndexedOrderObservation,
} from './core/orderEscrowV2Reconciliation';
import type { OrderContainments } from './database/orderContainments';

const query = `query OrderFinancialEvents($key: String!, $height: Int!, $names: [String!]!) {
  orderEscrowV2Events(
    where: { orderKey_eq: $key, blockNumber_lte: $height, eventName_in: $names },
    orderBy: [blockNumber_ASC, logIndex_ASC, id_ASC], limit: 5
  ) {
    chainId escrowAddress orderKey eventName blockNumber blockHash txHash logIndex parameters
  }
}`;

function requireValue(value: string | undefined, pattern: RegExp, name: string) {
  if (!value || !pattern.test(value)) throw new Error(`Invalid or missing --${name}`);
  return value;
}

function requireOriginalFunding(
  value: unknown,
  word: RegExp,
  address: RegExp,
): OriginalOrderFunding {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('The original order funding binding must be an object');
  const record = value as Record<string, unknown>;
  const get = (name: string, pattern: RegExp) =>
    requireValue(
      typeof record[name] === 'string' ? record[name].toLowerCase() : undefined,
      pattern,
      `funding-binding.${name}`,
    );
  return {
    fundingTxHash: get('fundingTxHash', word),
    fundingBlockHash: get('fundingBlockHash', word),
    fundedAgreementDigest: get('fundedAgreementDigest', word),
    settlementPolicyHash: get('settlementPolicyHash', word),
    buyerAddress: get('buyerAddress', address),
    supplierAddress: get('supplierAddress', address),
    revision: BigInt(get('revision', /^[1-9][0-9]{0,19}$/)),
    ricardianHash: get('ricardianHash', word),
    logisticsFee: BigInt(get('logisticsFee', /^(0|[1-9][0-9]{0,77})$/)),
    platformFees: BigInt(get('platformFees', /^(0|[1-9][0-9]{0,77})$/)),
    totalAmount: BigInt(get('totalAmount', /^[1-9][0-9]{0,77}$/)),
    firstTranche: BigInt(get('firstTranche', /^[1-9][0-9]{0,77}$/)),
    finalTranche: BigInt(get('finalTranche', /^[1-9][0-9]{0,77}$/)),
  };
}

/** Whether the indexer gave this row in its own format. Any other row is no statement about the order. */
function isObservation(value: unknown): value is IndexedOrderObservation {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  const text = (name: string, pattern: RegExp) =>
    typeof row[name] === 'string' && pattern.test(row[name]);
  const { parameters } = row;
  return (
    text('chainId', /^[1-9][0-9]{0,15}$/) &&
    text('escrowAddress', /^0x[a-f0-9]{40}$/) &&
    ['orderKey', 'blockHash', 'txHash'].every((name) => text(name, /^0x[a-f0-9]{64}$/)) &&
    orderFinancialEvents.some((name) => name === row.eventName) &&
    [row.blockNumber, row.logIndex].every((at) => Number.isSafeInteger(at) && Number(at) >= 0) &&
    typeof parameters === 'object' &&
    parameters !== null &&
    Object.values(parameters).every((given) => ['string', 'boolean'].includes(typeof given))
  );
}

function safeEndpoint(value: string | undefined, name: string): URL {
  if (!value) throw new Error(`Missing --${name}`);
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw new Error(`Invalid --${name} endpoint`);
  return url;
}

export function witnessEndpoints(rpc: string | undefined, witness: string | undefined): URL[] {
  const endpoints = [safeEndpoint(rpc, 'rpc'), safeEndpoint(witness, 'witness-rpc')];
  if (endpoints[0].origin === endpoints[1].origin)
    throw new Error('Order reconciliation requires distinct RPC origins');
  return endpoints;
}

/** Reviews one order. A difference that both witnesses prove stops the payments of this order. */
export async function main(
  args: string[],
  containments: Pick<OrderContainments, 'contain' | 'recordClean' | 'recordPause'>,
) {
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
      'order-key': { type: 'string' },
      'funding-block': { type: 'string' },
      'funding-binding': { type: 'string' },
    },
  });
  const word = /^0x[a-f0-9]{64}$/;
  const address = /^0x[a-f0-9]{40}$/;
  const chainId = BigInt(requireValue(values.chain, /^[1-9][0-9]{0,15}$/, 'chain'));
  const escrow = requireValue(values.escrow?.toLowerCase(), address, 'escrow');
  const asset = requireValue(values.asset?.toLowerCase(), address, 'asset');
  const codehash = requireValue(values['code-hash']?.toLowerCase(), word, 'code-hash');
  const governanceSource = requireValue(
    values['governance-source']?.toLowerCase(),
    address,
    'governance-source',
  );
  const governanceCodehash = requireValue(
    values['governance-code-hash']?.toLowerCase(),
    word,
    'governance-code-hash',
  );
  const logRange = Number(requireValue(values['log-range'], /^[1-9][0-9]{0,5}$/, 'log-range'));
  const orderKey = requireValue(values['order-key']?.toLowerCase(), word, 'order-key');
  const fundingBlock = Number(
    requireValue(values['funding-block'], /^[1-9][0-9]{0,9}$/, 'funding-block'),
  );
  if (!values['funding-binding']) throw new Error('Missing --funding-binding');
  const originalFunding = requireOriginalFunding(
    JSON.parse(await readFile(values['funding-binding'], 'utf8')) as unknown,
    word,
    address,
  );
  const endpoints = witnessEndpoints(values.rpc, values['witness-rpc']);
  const coverage = safeEndpoint(values.coverage, 'coverage');
  const graphql = safeEndpoint(values.graphql, 'graphql');

  const indexedCoverage = await fetchWithTimeout(coverage.href, { redirect: 'error' }, 10_000);
  if (!indexedCoverage.ok) throw new Error('Finalized indexer coverage is unavailable');
  const report = (await indexedCoverage.json()) as {
    ready?: unknown;
    checkpoint?: {
      protocolVersion?: string;
      escrowAddress?: string;
      chainId?: string;
      blockNumber?: string;
      blockHash?: string;
    };
  } | null;
  const checkpoint = report?.checkpoint;
  if (report?.ready !== true) throw new Error('The indexer has no finalized coverage yet');
  if (
    checkpoint?.protocolVersion !== 'order_v2' ||
    checkpoint.escrowAddress !== escrow ||
    checkpoint.chainId !== String(chainId)
  )
    throw new Error('The indexer checkpoint belongs to a different protocol deployment');
  const height = Number(
    requireValue(checkpoint.blockNumber, /^[1-9][0-9]{0,9}$/, 'indexer-height'),
  );
  const hash = requireValue(checkpoint.blockHash, word, 'indexer-block-hash');
  if (height > 2147483647 || height < fundingBlock)
    throw new Error('The indexer has not reached the order funding block');

  const response = await fetchWithTimeout(
    graphql.href,
    {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        variables: { key: orderKey, height, names: orderFinancialEvents },
      }),
    },
    10_000,
  );
  if (!response.ok) throw new Error('Order event observations are unavailable');
  const result = (await response.json()) as {
    data?: { orderEscrowV2Events?: unknown };
    errors?: unknown;
  } | null;
  const rows = result?.data?.orderEscrowV2Events;
  // Funding, origin release, protection and resolution are the longest V2 financial path.
  if (result?.errors || !Array.isArray(rows) || rows.length > 4 || !rows.every(isObservation))
    throw new Error('The indexer returned invalid order event observations');

  const scope = {
    chainId,
    escrow,
    asset,
    codehash,
    governanceSource,
    governanceCodehash,
    logRange,
    orderKey,
    fundingBlock,
    originalFunding,
    checkpoint: { number: height, hash },
  };
  const providers = endpoints.map((endpoint) => {
    const request = new FetchRequest(endpoint.href);
    request.timeout = 10_000;
    return new JsonRpcProvider(request, chainId, { cacheTimeout: -1 });
  });
  try {
    const [primary, secondary] = await Promise.allSettled(
      providers.map((provider) => reconcileOrderEscrowV2(provider, scope, rows)),
    );
    const order = { chainId: Number(chainId), escrowAddress: escrow, orderKey };
    const recordPause = async () => {
      const paused = await Promise.all(
        providers.map((provider) => isOrderPausedAt(provider, scope)),
      ).catch(() => []);
      const orderPaused = paused.length === 2 && paused.every(Boolean);
      if (orderPaused) await containments.recordPause(order, scope.checkpoint);
      return orderPaused;
    };
    if (primary.status === 'rejected' || secondary.status === 'rejected') {
      const [first, second] = [primary, secondary].map((result) =>
        result.status === 'rejected' && result.reason instanceof OrderDiscrepancyError
          ? result.reason.discrepancy
          : null,
      );
      // One witness alone, or two different answers, prove nothing about the order.
      if (!first || !isDeepStrictEqual(first, second))
        throw primary.status === 'rejected'
          ? primary.reason
          : (secondary as PromiseRejectedResult).reason;
      const incident = await containments.contain(order, first, scope.checkpoint);
      await recordPause();
      throw new Error(
        `${first.message}. Payments of this order are stopped by ${incident.incident_reference}`,
      );
    }
    if (!isDeepStrictEqual(primary.value, secondary.value))
      throw new Error('Finalized order reconciliation differs between RPC witnesses');
    const cleared = await containments.recordClean(order, scope.checkpoint);
    return {
      ...primary.value,
      witnesses: 2,
      orderPaused: await recordPause(),
      ...(cleared ? { incidentWaitingForApproval: cleared.incident_reference } : {}),
    };
  } finally {
    for (const provider of providers) provider.destroy();
  }
}

if (require.main === module) {
  const review = async () => {
    const [{ pool, closeConnection }, { createOrderContainments }, { generateIncidentReference }] =
      await Promise.all([
        import('./database/connection'),
        import('./database/orderContainments'),
        import('./core/containment'),
      ]);
    try {
      return await main(
        process.argv.slice(2),
        createOrderContainments(pool, generateIncidentReference),
      );
    } finally {
      await closeConnection();
    }
  };
  void review().then(
    (report) => process.stdout.write(JSON.stringify(report) + '\n'),
    (error: unknown) => {
      process.stderr.write(
        (error instanceof Error ? error.message : 'Order reconciliation failed') + '\n',
      );
      process.exitCode = 1;
    },
  );
}
