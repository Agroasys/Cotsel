/** SPDX-License-Identifier: Apache-2.0 */
import { Pool } from 'pg';
import { createPostgresAccessLogStore, type AccessLogEntry } from '../src/core/accessLogStore';
import { dockerAvailable, withGovernancePostgres } from './helpers/governancePostgresHarness';

const describePostgres = dockerAvailable ? describe : describe.skip;

describePostgres('access-log scoped PostgreSQL reads', () => {
  test('filters JSONB context and references before paging under runtime RLS', async () => {
    await withGovernancePostgres(async (port) => {
      const previousTimezone = process.env.TZ;
      process.env.TZ = 'Africa/Dar_es_Salaam';
      const runtime = new Pool({
        host: '127.0.0.1',
        port,
        database: 'gateway_test',
        user: 'gateway_runtime',
        password: 'gateway-runtime-test',
        options: '-c app.service_name=gateway',
      });
      const wrongService = new Pool({
        host: '127.0.0.1',
        port,
        database: 'gateway_test',
        user: 'gateway_runtime',
        password: 'gateway-runtime-test',
        options: '-c app.service_name=treasury',
      });
      try {
        const store = createPostgresAccessLogStore(runtime);
        for (let id = 1; id <= 225; id++) {
          const contextId = id % 2 ? 'trade-1' : 'trade-10';
          const record: AccessLogEntry = {
            entryId: `entry-${String(id).padStart(4, '0')}`,
            eventType: 'trade.viewed',
            surface: '/trades',
            outcome: 'allowed',
            actor: {
              userId: 'admin',
              walletAddress: null,
              role: 'admin',
              sessionFingerprint: 'sha256:fixture',
              sessionDisplay: '[REDACTED]',
            },
            network: { ipFingerprint: null, ipDisplay: '[REDACTED]', userAgent: null },
            request: {
              requestId: `req-${id}`,
              correlationId: 'incident-1',
              method: 'GET',
              route: '/trades',
            },
            auditReferences: [{ type: 'settlement_handoff', reference: contextId }],
            metadata: { contextType: 'trade', contextId },
            createdAt: '2026-12-02T12:00:00.000Z',
          };
          await store.append(record);
        }
        const input = {
          contextType: 'trade',
          contextId: 'trade-1',
          referenceType: 'settlement_handoff' as const,
          reference: 'trade-1',
          limit: 50,
        };
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await store.list({ ...input, cursor });
          expect(page.items.every((item) => item.metadata.contextId === 'trade-1')).toBe(true);
          expect(page.items[0].createdAt).toBe('2026-12-02T12:00:00.000Z');
          expect(page.items.every((item) => item.request.correlationId === 'incident-1')).toBe(
            true,
          );
          ids.push(...page.items.map((item) => item.entryId));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(ids).toHaveLength(113);
        expect(new Set(ids).size).toBe(113);
        expect(ids[0]).toBe('entry-0225');
        expect(ids[ids.length - 1]).toBe('entry-0001');
        const mismatch = await store.list({ ...input, reference: 'trade-10' });
        expect(mismatch.items).toEqual([]);
        const injected = await store.list({ ...input, contextId: "trade-1' OR TRUE --" });
        expect(injected.items).toEqual([]);
        expect(
          (await createPostgresAccessLogStore(wrongService).list({ limit: 200 })).items,
        ).toEqual([]);
        const role = await runtime.query(
          'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
        );
        expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      } finally {
        await runtime.end();
        await wrongService.end();
        if (previousTimezone === undefined) delete process.env.TZ;
        else process.env.TZ = previousTimezone;
      }
    });
  }, 60000);
});
