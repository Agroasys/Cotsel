import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { JsonRpcProvider } from 'ethers';
import { fetchWithTimeout } from './utils/fetchWithTimeout';
import {
  isOrderPausedAt,
  orderFinancialEvents,
  type OriginalOrderFunding,
  type ReviewScope,
} from './core/orderEscrowV2Evidence';
import {
  OrderDiscrepancyError,
  reconcileOrderEscrowV2,
  type IndexedOrderObservation,
} from './core/orderEscrowV2Reconciliation';
import {
  ADDRESS,
  connectWitnesses,
  isIndexedEvent,
  readIndexerCheckpoint,
  requireValue,
  safeEndpoint,
  witnessEndpoints,
  WORD,
} from './order-v2-inputs';
import type { OrderContainments } from './database/orderContainments';

const query = `query OrderFinancialEvents($key: String!, $height: Int!, $names: [String!]!) {
  orderEscrowV2Events(
    where: { orderKey_eq: $key, blockNumber_lte: $height, eventName_in: $names },
    orderBy: [blockNumber_ASC, logIndex_ASC, id_ASC], limit: 5
  ) {
    chainId escrowAddress orderKey eventName blockNumber blockHash txHash logIndex parameters
  }
}`;

const isObservation = (row: unknown): row is IndexedOrderObservation =>
  isIndexedEvent(row, orderFinancialEvents) && row.orderKey !== null;

export function requireOriginalFunding(value: unknown): OriginalOrderFunding {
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
    fundingTxHash: get('fundingTxHash', WORD),
    fundingBlockHash: get('fundingBlockHash', WORD),
    fundedAgreementDigest: get('fundedAgreementDigest', WORD),
    settlementPolicyHash: get('settlementPolicyHash', WORD),
    buyerAddress: get('buyerAddress', ADDRESS),
    supplierAddress: get('supplierAddress', ADDRESS),
    revision: BigInt(get('revision', /^[1-9][0-9]{0,19}$/)),
    ricardianHash: get('ricardianHash', WORD),
    logisticsFee: BigInt(get('logisticsFee', /^(0|[1-9][0-9]{0,77})$/)),
    platformFees: BigInt(get('platformFees', /^(0|[1-9][0-9]{0,77})$/)),
    totalAmount: BigInt(get('totalAmount', /^[1-9][0-9]{0,77}$/)),
    firstTranche: BigInt(get('firstTranche', /^[1-9][0-9]{0,77}$/)),
    finalTranche: BigInt(get('finalTranche', /^[1-9][0-9]{0,77}$/)),
  };
}

export type Containments = Pick<OrderContainments, 'contain' | 'recordClean' | 'recordPause'>;

/** Reviews one order. A difference that both witnesses prove stops the payments of this order. */
export async function main(args: string[], containments: Containments) {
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
  const chainId = BigInt(requireValue(values.chain, /^[1-9][0-9]{0,15}$/, 'chain'));
  const escrow = requireValue(values.escrow?.toLowerCase(), ADDRESS, 'escrow');
  const asset = requireValue(values.asset?.toLowerCase(), ADDRESS, 'asset');
  const codehash = requireValue(values['code-hash']?.toLowerCase(), WORD, 'code-hash');
  const governanceSource = requireValue(
    values['governance-source']?.toLowerCase(),
    ADDRESS,
    'governance-source',
  );
  const governanceCodehash = requireValue(
    values['governance-code-hash']?.toLowerCase(),
    WORD,
    'governance-code-hash',
  );
  const logRange = Number(requireValue(values['log-range'], /^[1-9][0-9]{0,5}$/, 'log-range'));
  const orderKey = requireValue(values['order-key']?.toLowerCase(), WORD, 'order-key');
  const fundingBlock = Number(
    requireValue(values['funding-block'], /^[1-9][0-9]{0,9}$/, 'funding-block'),
  );
  if (!values['funding-binding']) throw new Error('Missing --funding-binding');
  const originalFunding = requireOriginalFunding(
    JSON.parse(await readFile(values['funding-binding'], 'utf8')) as unknown,
  );
  const endpoints = witnessEndpoints(values.rpc, values['witness-rpc']);
  const coverage = safeEndpoint(values.coverage, 'coverage');
  const graphql = safeEndpoint(values.graphql, 'graphql');

  const { number: height, hash } = await readIndexerCheckpoint(coverage, { chainId, escrow });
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
  const providers = connectWitnesses(endpoints, chainId);
  try {
    return await reviewOrder(providers, scope, rows, containments);
  } finally {
    for (const provider of providers) provider.destroy();
  }
}

/** Compares one order on both witnesses with its signed funding and with the indexer. */
export async function reviewOrder(
  providers: JsonRpcProvider[],
  scope: ReviewScope,
  rows: IndexedOrderObservation[],
  containments: Containments,
) {
  const [primary, secondary] = await Promise.allSettled(
    providers.map((provider) => reconcileOrderEscrowV2(provider, scope, rows)),
  );
  const order = {
    chainId: Number(scope.chainId),
    escrowAddress: scope.escrow,
    orderKey: scope.orderKey,
  };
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
