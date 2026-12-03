/** SPDX-License-Identifier: Apache-2.0 */
import { OperationsDiagnosticsService } from '../src/core/operationsDiagnosticsService';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { SettlementService } from '../src/core/settlementService';
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { baseTestGatewayConfig } from './support/testConfig';

const describePostgres = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
describePostgres('durable operations diagnostic reads under runtime privileges', () => {
  jest.setTimeout(90_000);
  it('paginates persistent gasless observations, excludes ordinary records and filters the exact handoff', async () => {
    const db = await createUserActionEnginePostgres();
    try {
      const service = new SettlementService(
        baseTestGatewayConfig,
        createPostgresSettlementStore(db.runtime),
      );
      const create = (platformHandoffId: string) =>
        service.createHandoff({
          platformId: 'diagnostics',
          platformHandoffId,
          tradeId: platformHandoffId,
          phase: 'lock',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: '1.00',
          requestId: `create-${platformHandoffId}`,
        });
      const handoff = await create('trade-1');
      const other = await create('trade-10');
      for (const [id, providerStatus, eventType] of [
        [handoff.handoffId, 'gasless_request_accepted', 'accepted'],
        [handoff.handoffId, 'gasless_request_queued', 'queued'],
        [other.handoffId, 'gasless_request_accepted', 'accepted'],
        [other.handoffId, 'ordinary_request_accepted', 'accepted'],
      ] as const) {
        await service.recordExecutionEvent({
          handoffId: id,
          eventType,
          executionStatus: eventType,
          reconciliationStatus: 'pending',
          providerStatus,
          observedAt: new Date().toISOString(),
          requestId: `${providerStatus}-${id}`,
        });
      }
      const diagnostics = new OperationsDiagnosticsService(
        baseTestGatewayConfig,
        '0.1.0',
        db.runtime,
      );
      const first = await diagnostics.listRelayerAttempts({ limit: 2, offset: 0 });
      const second = await diagnostics.listRelayerAttempts({ limit: 2, offset: 2 });
      expect(first.pagination.hasMore).toBe(true);
      expect(second.pagination.hasMore).toBe(false);
      expect([...first.items, ...second.items]).toHaveLength(3);
      expect(new Set([...first.items, ...second.items].map((row) => row.eventId)).size).toBe(3);
      const scoped = await diagnostics.listRelayerAttempts({
        limit: 200,
        offset: 0,
        handoffId: handoff.handoffId,
      });
      expect(scoped.items).toHaveLength(2);
      expect(scoped.items.every((row) => row.tradeId === 'trade-1')).toBe(true);
      // A fresh service instance reads the same durable observations after process-local state is lost.
      const restarted = new OperationsDiagnosticsService(
        baseTestGatewayConfig,
        '0.1.0',
        db.runtime,
      );
      expect((await restarted.listRelayerAttempts({ limit: 2, offset: 0 })).items).toEqual(
        first.items,
      );
    } finally {
      await db.close();
    }
  });
});
