/** SPDX-License-Identifier: Apache-2.0 */
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { SettlementService } from '../src/core/settlementService';
import { makeDurableTrade } from './helpers/durableCreateTradeFixture';
import { config } from './helpers/gaslessManagedSignerFixtures';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('PostgreSQL settlement callback delivery leases', () => {
  test.each(['delivered', 'failed'] as const)(
    'uses the database clock when a %s update carries a stale completion timestamp',
    async (outcome) => {
      const database = await createUserActionEnginePostgres();
      try {
        const store = createPostgresSettlementStore(database.runtime!);
        const service = new SettlementService(
          {
            ...config,
            settlementCallbackEnabled: true,
            settlementCallbackUrl: 'https://fixture.invalid/callback',
            settlementCallbackApiKey: 'fixture-key',
            settlementCallbackApiSecret: 'fixture-secret',
          },
          store,
        );
        const input = await makeDurableTrade(database.runtime!);
        const { callbackDelivery } = await service.recordExecutionEvent({
          handoffId: input.handoffId,
          eventType: 'accepted',
          executionStatus: 'accepted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: input.requestId,
        });
        const id = callbackDelivery.deliveryId;
        // Both the claim and its expiry precede database time. The stale
        // completion alone would satisfy the lease check without clock_timestamp().
        const { rows } = await database.runtime!.query<{ claimed: Date; expired: Date }>(
          `UPDATE settlement_callback_deliveries
           SET next_attempt_at = NOW() - INTERVAL '3 minutes'
           WHERE delivery_id = $1 AND status = 'pending'
           RETURNING NOW() - INTERVAL '2 minutes' AS claimed,
                     NOW() - INTERVAL '1 minute' AS expired`,
          [id],
        );
        expect(rows).toHaveLength(1);
        const at = rows[0].claimed.toISOString();
        const expiresAt = rows[0].expired.toISOString();
        const claimed = await store.markCallbackDelivering(id, 'expired', at, expiresAt);
        expect(claimed).toMatchObject({ leaseOwner: 'expired', leaseExpiresAt: expiresAt });
        const result =
          outcome === 'delivered'
            ? await store.markCallbackDelivered(id, 'expired', at, 202)
            : await store.markCallbackFailed(id, 'expired', {
                attemptedAt: at,
                responseStatus: 500,
                errorMessage: 'late',
                nextAttemptAt: at,
                deadLetter: false,
              });
        expect(result).toBe(false);
      } finally {
        await database.close();
      }
    },
    30_000,
  );
  test.each(['delivered', 'failed'] as const)(
    'rejects an expired owner recording %s before any replacement',
    async (outcome) => {
      const database = await createUserActionEnginePostgres();
      try {
        const store = createPostgresSettlementStore(database.runtime!);
        const service = new SettlementService(
          {
            ...config,
            settlementCallbackEnabled: true,
            settlementCallbackUrl: 'https://fixture.invalid/callback',
            settlementCallbackApiKey: 'fixture-key',
            settlementCallbackApiSecret: 'fixture-secret',
          },
          store,
        );
        const input = await makeDurableTrade(database.runtime!);
        const { callbackDelivery } = await service.recordExecutionEvent({
          handoffId: input.handoffId,
          eventType: 'accepted',
          executionStatus: 'accepted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: input.requestId,
        });
        const id = callbackDelivery.deliveryId;
        await store.markCallbackDelivering(
          id,
          'expired',
          '2100-01-01T00:00:00.000Z',
          '2100-01-01T00:00:30.000Z',
        );
        const at = '2100-01-01T00:00:30.000Z';
        const result =
          outcome === 'delivered'
            ? await store.markCallbackDelivered(id, 'expired', at, 202)
            : await store.markCallbackFailed(id, 'expired', {
                attemptedAt: at,
                responseStatus: 500,
                errorMessage: 'late',
                nextAttemptAt: at,
                deadLetter: false,
              });
        expect(result).toBe(false);
        expect(await store.getCallbackDelivery(id)).toMatchObject({
          status: 'delivering',
          attemptCount: 1,
        });
      } finally {
        await database.close();
      }
    },
    30_000,
  );

  test('replacement reclaims an expired delivery once with the same event ID and fences the old owner', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const store = createPostgresSettlementStore(pool);
      const service = new SettlementService(
        {
          ...config,
          settlementCallbackEnabled: true,
          settlementCallbackUrl: 'https://fixture.invalid/callback',
          settlementCallbackApiKey: 'fixture-key',
          settlementCallbackApiSecret: 'fixture-secret',
        },
        store,
      );
      const input = await makeDurableTrade(pool);
      const { event, callbackDelivery } = await service.recordExecutionEvent({
        handoffId: input.handoffId,
        eventType: 'accepted',
        executionStatus: 'accepted',
        reconciliationStatus: 'pending',
        observedAt: new Date().toISOString(),
        requestId: input.requestId,
      });
      const id = callbackDelivery.deliveryId;
      const claimed = await store.markCallbackDelivering(
        id,
        'original',
        '2100-01-01T00:00:00.000Z',
        '2100-01-01T00:00:30.000Z',
      );
      expect(claimed).toMatchObject({
        eventId: event.eventId,
        attemptCount: 1,
        leaseOwner: 'original',
      });

      // This receiver is a local deduplication fixture, not backend acceptance evidence.
      const seen = new Set<string>();
      let applications = 0;
      const receive = (body: Record<string, unknown>) => {
        const eventId = body.eventId as string;
        if (!seen.has(eventId)) {
          seen.add(eventId);
          applications++;
        }
      };
      receive(claimed!.requestBody);
      expect(await store.getDueCallbackDeliveries(10, '2100-01-01T00:00:29.999Z')).toHaveLength(0);
      const candidates = await store.getDueCallbackDeliveries(10, '2100-01-01T00:00:30.000Z');
      expect(candidates.map((delivery) => delivery.deliveryId)).toEqual([id]);
      const replacements = await Promise.all(
        ['replacement-a', 'replacement-b'].map((owner) =>
          store.markCallbackDelivering(
            id,
            owner,
            '2100-01-01T00:00:30.000Z',
            '2100-01-01T00:01:00.000Z',
          ),
        ),
      );
      const winner = replacements.find((delivery) => delivery !== null)!;
      expect(replacements.filter(Boolean)).toHaveLength(1);
      expect(winner).toMatchObject({ eventId: event.eventId, attemptCount: 2 });
      receive(winner.requestBody);
      expect(applications).toBe(1);
      expect([...seen]).toEqual([event.eventId]);
      await expect(
        store.markCallbackDelivered(id, 'original', '2100-01-01T00:00:31.000Z', 202),
      ).resolves.toBe(false);
      await expect(
        store.markCallbackFailed(id, 'original', {
          attemptedAt: '2100-01-01T00:00:31.000Z',
          responseStatus: 500,
          errorMessage: 'stale',
          nextAttemptAt: '2100-01-01T00:02:00.000Z',
          deadLetter: false,
        }),
      ).resolves.toBe(false);
      await expect(
        store.markCallbackDelivered(id, winner.leaseOwner!, '2100-01-01T00:00:32.000Z', 202),
      ).resolves.toBe(true);
      expect(await store.getCallbackDelivery(id)).toMatchObject({
        eventId: event.eventId,
        status: 'delivered',
        attemptCount: 2,
        leaseOwner: null,
      });
    } finally {
      await database.close();
    }
  }, 30_000);
});
