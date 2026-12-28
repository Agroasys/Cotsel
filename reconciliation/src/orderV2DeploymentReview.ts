import type { JsonRpcProvider } from 'ethers';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import { orderFinancialEvents } from './core/orderEscrowV2Evidence';
import type { IndexedOrderObservation } from './core/orderEscrowV2Reconciliation';
import type { OrderRunResult } from './database/orderRuns';
import { reviewDeployment, type readDeployment } from './order-v2-coverage-cli';
import { describeError } from './order-v2-inputs';
import { requireOriginalFunding, reviewOrder, type Containments } from './order-v2-review-cli';

type Orders = OrderRunManifest['orders'];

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
  const orders: Orders = [];
  for (const { eventName, orderKey, blockNumber } of events) {
    if (eventName !== 'OrderFunded' || !orderKey) continue;
    if (!signed.has(orderKey)) {
      orders.push({ orderKey, result: 'missing_binding' });
      continue;
    }
    assertHeld();
    const rows = indexed.filter(
      (row): row is IndexedOrderObservation =>
        row.orderKey === orderKey && orderFinancialEvents.some((name) => name === row.eventName),
    );
    try {
      const scope = {
        ...input.deployment,
        orderKey,
        fundingBlock: blockNumber,
        originalFunding: requireOriginalFunding(signed.get(orderKey)),
        checkpoint: report.checkpoint,
      };
      await reviewOrder(providers, scope, rows, containments);
      orders.push({ orderKey, result: 'reconciled' });
    } catch (error) {
      process.stderr.write(`${orderKey}: ${describeError(error)}\n`);
      orders.push({ orderKey, result: 'not_reconciled' });
    }
  }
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
