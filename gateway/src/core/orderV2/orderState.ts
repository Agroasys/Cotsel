/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import { parseOrderFundingBindingV2 } from '@agroasys/sdk';
import { GatewayError } from '../../errors';
import type { OrderCommandServiceDependencies } from './orderCommandService';
import type { OrderCommandStore } from './orderCommandStore';
import { invalidRequest } from './orderCommandView';

type OrderScope = Parameters<OrderCommandStore['leftoverHolds']>[0];

/** `findLeftoverHolds` also moves a hold forward, so it runs before the chain is read. */
export async function readOrderState(
  {
    relayer,
    store,
    containment,
  }: Pick<OrderCommandServiceDependencies, 'relayer' | 'store' | 'containment'>,
  findLeftoverHolds: (order: OrderScope) => Promise<string[]>,
  ownerServiceId: string,
  value: unknown,
  settlementTransactionHash?: string,
) {
  let binding: OrderFundingBindingV2;
  try {
    binding = parseOrderFundingBindingV2(value);
  } catch (error) {
    throw invalidRequest(error);
  }
  const order = {
    chainId: Number(binding.chainId),
    escrowAddress: binding.escrowAddress,
    orderKey: binding.orderKey,
  };
  if (!(await store.ownsOrder(ownerServiceId, order, binding.agreementDigest)))
    throw new GatewayError(404, 'NOT_FOUND', 'This service has no finalized funding of this order');
  const leftoverHolds = await findLeftoverHolds(order);
  const [state, incident] = await Promise.all([
    relayer.finalizedState(binding),
    containment(order).then(
      (found) => found ?? { state: 'CLEAR' as const, incidentReference: null },
      () => ({ state: 'UNKNOWN' as const, incidentReference: null }),
    ),
  ]);
  const closure = state.phase === 'closed' ? await store.finalizedClosure(order) : null;
  return {
    ...state,
    /** An internal stop. Only `orderPaused` says that the escrow itself is stopped. */
    incident,
    protectionRecorded: await store.isProtected(order),
    /** Corrections that the owning service must review, because their dispute ended. */
    leftoverHolds,
    closure: closure && { action: closure.action, ...closure.evidence! },
    governedSettlement:
      state.phase === 'closed' && !closure && settlementTransactionHash
        ? await relayer.verifyGovernedSettlement(binding, settlementTransactionHash)
        : null,
  };
}
