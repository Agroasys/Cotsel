/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderCommand } from './orderCommandRow';
import { randomBytes } from 'node:crypto';
import {
  readOrderContainment,
  type OrderContainmentStatus,
  type OrderIdentity,
} from '@agroasys/shared-db/orderContainment';
import type { ReconciliationEvidenceConfig } from '../../config/reconciliationEvidenceConfig';

/** Short, because the relayer lock is held while the last question before a broadcast is open. */
const TIMEOUT_MS = 3_000;

/** The reconciliation incident that stops an order. It throws when nobody can say, and that is not `null`. */
export type OrderContainmentReader = (
  order: OrderIdentity,
) => Promise<OrderContainmentStatus | null>;

export function createOrderContainmentReader(
  config: Pick<ReconciliationEvidenceConfig, 'baseUrl' | 'publicKeys'> | null,
  fetchImpl: typeof fetch = fetch,
): OrderContainmentReader {
  return async ({ chainId, escrowAddress, orderKey }) => {
    if (!config) throw new Error('Reconciliation evidence is not configured');
    const order = {
      chainId,
      escrowAddress: escrowAddress.toLowerCase(),
      orderKey: orderKey.toLowerCase(),
    };
    const challenge = randomBytes(32).toString('hex');
    const response = await fetchImpl(
      `${config.baseUrl}/order-containments/${chainId}/${order.escrowAddress}/${order.orderKey}?challenge=${challenge}`,
      {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
        headers: { accept: 'application/json' },
      },
    );
    if (!response.ok) throw new Error('Reconciliation evidence is unavailable');
    return readOrderContainment(await response.json(), order, {
      challenge,
      publicKeys: config.publicKeys,
    });
  };
}

/** An open incident stops a payment, and so does an unreadable answer. Neither stops a protection. */
export function isPaymentContained(
  containment: OrderContainmentReader,
  { effect, ...order }: OrderCommand,
): Promise<boolean> {
  if (effect !== 'payout') return Promise.resolve(false);
  return containment(order).then(
    (incident) => incident !== null,
    () => true,
  );
}
