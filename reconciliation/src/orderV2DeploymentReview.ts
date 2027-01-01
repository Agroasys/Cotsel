import type { JsonRpcProvider } from 'ethers';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import type { DeploymentEvent } from './core/orderEscrowV2Coverage';
import { orderFinancialEvents } from './core/orderEscrowV2Evidence';
import type { IndexedOrderObservation } from './core/orderEscrowV2Reconciliation';
import type { OrderRunResult } from './database/orderRuns';
import { reviewDeployment, type readDeployment } from './order-v2-coverage-cli';
import { describeError } from './order-v2-inputs';
import { inGroups } from './utils/inGroups';
import { requireOriginalFunding, reviewOrder, type Containments } from './order-v2-review-cli';

type Orders = OrderRunManifest['orders'];

/** Fewer than the connections of the database pool, because each order can write its own incident. */
const ORDERS_AT_ONCE = 8;

/**
 * Finds every order of the deployment and reviews the money of each one at the same checkpoint. `bindings` holds
 * the signed funding of each order as the application recorded it. An order in only one of the two lists is
 * reported, so neither the chain nor the application decides alone what is looked at.
 */
export async function reviewAllOrders(
  providers: JsonRpcProvider[],
  input: ReturnType<typeof readDeployment>,
  bindings: Record<string, unknown>,
  containments: Containments,
  assertHeld: () => void,
): Promise<OrderRunResult> {
  const { report, events, indexed } = await reviewDeployment(providers, input);
  const signed = new Map(Object.entries(bindings).map(([key, one]) => [key.toLowerCase(), one]));
  const isFinancialEventOf = (key: string) => (row: DeploymentEvent) =>
    row.orderKey === key && orderFinancialEvents.some((name) => name === row.eventName);
  const review = async (orderKey: string, blockNumber: number): Promise<Orders[number]> => {
    if (!signed.has(orderKey)) return { orderKey, result: 'missing_binding' };
    const rows = indexed.filter(isFinancialEventOf(orderKey)) as IndexedOrderObservation[];
    try {
      const scope = {
        ...input.deployment,
        orderKey,
        fundingBlock: blockNumber,
        eventBlocks: events.filter(isFinancialEventOf(orderKey)).map((event) => event.blockNumber),
        originalFunding: requireOriginalFunding(signed.get(orderKey)),
        checkpoint: report.checkpoint,
      };
      await reviewOrder(providers, scope, rows, containments);
      return { orderKey, result: 'reconciled' };
    } catch (error) {
      process.stderr.write(`${orderKey}: ${describeError(error)}\n`);
      return { orderKey, result: 'not_reconciled' };
    }
  };
  const funded = events.flatMap(({ eventName, orderKey, blockNumber }) =>
    eventName === 'OrderFunded' && orderKey ? [{ orderKey, blockNumber }] : [],
  );
  const orders = await inGroups(
    funded,
    ORDERS_AT_ONCE,
    ({ orderKey, blockNumber }) => review(orderKey, blockNumber),
    assertHeld,
  );
  const onChain = new Set(orders.map(({ orderKey }) => orderKey));
  for (const orderKey of signed.keys())
    if (!onChain.has(orderKey)) orders.push({ orderKey, result: 'not_on_chain' });
  return {
    coverageComplete: report.complete,
    codehash: input.deployment.codehash,
    deploymentBlock: report.deploymentBlock,
    checkpoint: report.checkpoint,
    checkpointAt: report.checkpointAt,
    treasuryAccrued: report.treasuryAccrued,
    orders,
    gaps: report.gaps,
  };
}
