/** SPDX-License-Identifier: Apache-2.0 */
import { baseTestGatewayConfig } from './support/testConfig';
import { createInMemorySettlementStore } from '../src/core/inMemorySettlementStore';
import { ReconciliationReadService } from '../src/core/reconciliationReadService';
import { SettlementService } from '../src/core/settlementService';

test('lists and opens a handoff with the same reason when an earlier callback was lost', async () => {
  const store = createInMemorySettlementStore();
  const service = new SettlementService(
    {
      ...baseTestGatewayConfig,
      settlementCallbackEnabled: true,
      settlementCallbackUrl: 'http://127.0.0.1:1/unused-callback',
      settlementCallbackApiKey: 'fixture-key',
      settlementCallbackApiSecret: 'fixture-secret',
    },
    store,
  );
  const source = { requestId: 'queue-test', sourceApiKeyId: 'fixture-key' };
  const { handoffId } = await service.createHandoff({
    platformId: 'queue-test',
    platformHandoffId: 'earlier-loss',
    tradeId: '1',
    phase: 'lock',
    settlementChannel: 'cotsel_escrow',
    displayCurrency: 'USD',
    displayAmount: '1.00',
    ...source,
  });
  const attemptedAt = new Date(Date.now() + 60_000).toISOString();
  const leaseExpiresAt = new Date(Date.now() + 120_000).toISOString();
  const send = async (eventType: 'submitted' | 'confirmed') => {
    const { callbackDelivery } = await service.recordExecutionEvent({
      handoffId,
      eventType,
      executionStatus: eventType,
      reconciliationStatus: 'pending',
      observedAt: new Date().toISOString(),
      ...source,
    });
    const { deliveryId } = callbackDelivery;
    await store.markCallbackDelivering(deliveryId, 'worker', attemptedAt, leaseExpiresAt);
    return deliveryId;
  };
  await store.markCallbackFailed(await send('submitted'), 'worker', {
    attemptedAt,
    nextAttemptAt: leaseExpiresAt,
    errorMessage: 'Refused',
    deadLetter: true,
  });
  await store.markCallbackDelivered(await send('confirmed'), 'worker', attemptedAt, 200);

  const reader = new ReconciliationReadService(store);
  const expected = {
    callbackStatus: 'delivered',
    undeliveredCallback: 'dead_letter',
    priority: 'high',
  };
  const list = await reader.listReconciliation({ queue: 'delivery', limit: 10, offset: 0 });
  expect(list.items).toEqual([expect.objectContaining(expected)]);
  expect((await reader.getReconciliationHandoff(handoffId)).handoff).toMatchObject(expected);
});
