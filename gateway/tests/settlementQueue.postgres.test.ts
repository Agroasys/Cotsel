/** SPDX-License-Identifier: Apache-2.0 */
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { baseTestGatewayConfig } from './support/testConfig';
import { exceptionPriority } from '../src/core/settlementQueue';
import { SettlementService } from '../src/core/settlementService';
import { createPostgresSettlementStore } from '../src/core/settlementStore';

const describePostgres =
  process.env.GATEWAY_TEST_USE_LOCAL_POSTGRES === 'true' ||
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL)
    ? describe
    : describe.skip;

describePostgres('settlement exception queues', () => {
  jest.setTimeout(60_000);

  test('keeps an earlier lost callback in the queue after a later one is delivered', async () => {
    const db = await createUserActionEnginePostgres();
    try {
      const store = createPostgresSettlementStore(db.runtime);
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
      const create = async (name: string) => {
        const { handoffId } = await service.createHandoff({
          platformId: 'queue-test',
          platformHandoffId: name,
          tradeId: '1',
          phase: 'lock',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: '1.00',
          requestId: 'queue-test',
          sourceApiKeyId: 'fixture-key',
        });
        const event = await service.recordExecutionEvent({
          handoffId,
          eventType: 'submitted',
          executionStatus: 'submitted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: 'queue-test',
          sourceApiKeyId: 'fixture-key',
        });
        return { handoffId, deliveryId: event.callbackDelivery.deliveryId };
      };
      // Created first, so only the severity can rank it second.
      const failed = await create('failed');
      const lost = await create('lost');
      const healthy = await create('healthy');
      const setDelivery = (deliveryId: string, status: string) =>
        db.owner.query(
          'UPDATE settlement_callback_deliveries SET status = $2 WHERE delivery_id = $1',
          [deliveryId, status],
        );
      await setDelivery(lost.deliveryId, 'dead_letter');
      await setDelivery(failed.deliveryId, 'failed');
      // The handoff rows show the callback of a later event, which was delivered.
      await db.owner.query("UPDATE settlement_handoffs SET callback_status = 'delivered'");

      for (const queue of ['delivery', 'attention'] as const) {
        const page = await store.listHandoffs({ queue, limit: 10, offset: 0 });
        expect(page.total).toBe(2);
        expect(page.items.map((item) => [item.handoffId, exceptionPriority(item)])).toEqual([
          [lost.handoffId, 'high'],
          [failed.handoffId, 'review'],
        ]);
      }
      // Opening a listed handoff must show the priority and cause that the list showed.
      const opened = await store.getHandoff(lost.handoffId);
      expect(opened).toMatchObject({
        callbackStatus: 'delivered',
        undeliveredCallback: 'dead_letter',
      });
      expect(opened && exceptionPriority(opened)).toBe('high');
      await db.owner.query(
        "UPDATE settlement_handoffs SET updated_at = NOW() + interval '1 minute' WHERE handoff_id = $1",
        [lost.handoffId],
      );
      expect((await store.getTradeSettlementProjectionMap(['1'])).get('1')).toMatchObject({
        handoffId: lost.handoffId,
        callbackStatus: 'delivered',
        undeliveredCallback: 'dead_letter',
      });
      expect((await store.getHandoff(healthy.handoffId))?.undeliveredCallback).toBeUndefined();
      const all = await store.listHandoffs({ limit: 10, offset: 0 });
      expect(all.items.map((item) => item.handoffId)).toContain(healthy.handoffId);
      expect(all.total).toBe(3);

      await setDelivery(lost.deliveryId, 'pending');
      expect((await store.listHandoffs({ queue: 'delivery', limit: 10, offset: 0 })).total).toBe(1);
    } finally {
      await db.close();
    }
  });
});
