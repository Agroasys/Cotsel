/** SPDX-License-Identifier: Apache-2.0 */
import type { Server } from 'node:http';
import { createApp } from '../src/app';
import { createOperationsRouter } from '../src/routes/operations';
import { OperationsDiagnosticsService } from '../src/core/operationsDiagnosticsService';
import { ChainPostureService } from '../src/core/chainPosture';
import { NotificationBacklogService } from '../src/core/notificationBacklog';
import { RelayerNoncePostureService } from '../src/core/relayerNoncePosture';
import { baseTestGatewayConfig as config } from './support/testConfig';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createSchemaValidator } from '../src/openapi/contract';

const unreachable = jest.fn().mockRejectedValue(new Error('https://rpc.example/secret-key'));
const ownerBacklog = {
  service: 'reconciliation',
  observedAt: '2026-12-28T00:00:00.000Z',
  stats: { pending: 1, oldestPendingAgeMs: 5, deadLetters: 0, awaitingEscalation: 0 },
  items: [
    {
      id: '4',
      eventType: 'RECONCILIATION_CRITICAL_DRIFT',
      severity: 'critical',
      state: 'PENDING',
      attempts: 1,
      occurrences: 2,
      lastError: 'Webhook responded 503',
      createdAt: '2026-12-28T00:00:00.000Z',
      lastSeenAt: '2026-12-28T00:00:00.000Z',
      nextAttemptAt: '2026-12-28T00:01:00.000Z',
      deadLetteredAt: null,
      escalatedAt: null,
      escalationReason: null,
      escalationAttempts: 0,
      escalationLastError: null,
      redrivenAs: null,
      tradeId: '7',
      requestId: null,
      event: { message: 'owner-only text' },
    },
  ],
  pagination: { limit: 1, offset: 0, hasMore: false },
};
const ownerFetch = jest.fn(async () => Response.json(ownerBacklog));
const nonceQuery = jest.fn(async (sql: string) => ({
  rows: sql.includes('GROUP BY')
    ? [{ signer: `0x${'1'.repeat(40)}`, highest: '4', unresolved: 0 }]
    : [],
}));

async function start(role: string | null = 'admin', configured = true) {
  const reader = new OperationsDiagnosticsService(config, '0.1.0', {
    query: jest.fn().mockResolvedValue({ rows: [] }),
  });
  const router = createOperationsRouter({
    config,
    authSessionClient: {
      resolveSession: jest.fn().mockResolvedValue(
        role
          ? {
              userId: 'u1',
              role,
              walletAddress: null,
              capabilities: [],
              signerAuthorizations: [],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            }
          : null,
      ),
      checkReadiness: jest.fn(),
    },
    operationsSummaryService: { getOperationsSummary: jest.fn() },
    operationsDiagnosticsService: configured ? reader : undefined,
    chainPostureService: configured
      ? new ChainPostureService(config, () => reader.readIndexer(), unreachable)
      : undefined,
    notificationBacklogService: configured
      ? new NotificationBacklogService(
          { ...config, reconciliationBaseUrl: 'http://reconciliation.example' },
          { fetch: ownerFetch },
        )
      : undefined,
    relayerNonceService: configured
      ? new RelayerNoncePostureService(config, { query: nonceQuery }, unreachable)
      : undefined,
  });
  const app = createApp(config, {
    version: '1',
    commitSha: 'abc',
    buildTime: 'now',
    readinessCheck: async () => [],
    extraRouter: router,
  });
  const server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  return {
    reader,
    base: `http://127.0.0.1:${address.port}/api/dashboard-gateway/v1`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
const protectedPaths = [
  '/operations/diagnostics',
  '/operations/gasless-relayer/attempts',
  '/operations/chain-posture',
  '/operations/gasless-relayer/nonces',
  '/operations/notifications',
  '/operations/notifications/oracle',
];
const headers = { authorization: 'Bearer session', 'x-request-id': 'diagnostics-request' };

describe('operations diagnostics read contracts', () => {
  const spec = loadOpenApiSpec();
  it.each([
    ['/operations/diagnostics', '#/components/schemas/OperationsDiagnosticsSnapshot'],
    ['/operations/gasless-relayer/attempts', '#/components/schemas/RelayerAttemptsSnapshot'],
  ])('returns a schema-valid authorized read for %s', async (path, schema) => {
    const instance = await start();
    try {
      const response = await fetch(`${instance.base}${path}`, { headers });
      const body = await response.json();
      expect(response.status).toBe(200);
      const validate = createSchemaValidator(spec, schema);
      expect(validate(body.data)).toBe(true);
      expect(response.headers.get('x-request-id')).toBe('diagnostics-request');
    } finally {
      await instance.close();
    }
  });

  it.each([
    ['/operations/chain-posture', '#/components/schemas/ChainPostureResponse'],
    ['/operations/gasless-relayer/nonces', '#/components/schemas/RelayerNoncePostureResponse'],
  ])('%s stays schema-valid and private when no RPC answers', async (path, schema) => {
    const instance = await start();
    try {
      const response = await fetch(`${instance.base}${path}`, { headers });
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(createSchemaValidator(spec, schema)(body)).toBe(true);
      expect(JSON.stringify(body)).not.toContain('secret-key');
    } finally {
      await instance.close();
    }
  });

  it('reads one owner, drops unlisted fields and refuses an unknown or malformed owner', async () => {
    const instance = await start();
    const read = async (path: string) => {
      const response = await fetch(`${instance.base}/operations/notifications${path}`, { headers });
      return { status: response.status, body: await response.json() };
    };
    try {
      const page = await read('/reconciliation?limit=1');
      expect(page.status).toBe(200);
      expect(
        createSchemaValidator(
          spec,
          '#/components/schemas/NotificationBacklogPageResponse',
        )(page.body),
      ).toBe(true);
      expect(JSON.stringify(page.body)).not.toContain('owner-only text');

      const summary = await read('');
      expect(
        createSchemaValidator(
          spec,
          '#/components/schemas/NotificationBacklogSummaryResponse',
        )(summary.body),
      ).toBe(true);
      expect(summary.body.data.services.map((row: { state: string }) => row.state)).toEqual([
        'not_configured',
        'available',
        'not_configured',
      ]);

      expect((await read('/treasury')).status).toBe(400);
      expect((await read('/oracle')).status).toBe(503);
      for (const broken of [
        { ...ownerBacklog, service: 'oracle' },
        { ...ownerBacklog, stats: { ...ownerBacklog.stats, pending: -1 } },
        { ...ownerBacklog, items: [{ ...ownerBacklog.items[0], state: 'SENT' }] },
        { ...ownerBacklog, items: [ownerBacklog.items[0], ownerBacklog.items[0]] },
      ]) {
        ownerFetch.mockResolvedValueOnce(Response.json(broken));
        expect((await read('/reconciliation?limit=1')).status).toBe(503);
      }
    } finally {
      await instance.close();
    }
  });

  it.each([null, 'buyer'])('protects every endpoint from role %s', async (role) => {
    const instance = await start(role);
    try {
      for (const path of protectedPaths) {
        const response = await fetch(`${instance.base}${path}`, { headers });
        expect(response.status).toBe(role ? 403 : 401);
      }
    } finally {
      await instance.close();
    }
  });

  it('validates bounded queries before reading durable records', async () => {
    const instance = await start();
    const spy = jest.spyOn(instance.reader, 'listRelayerAttempts');
    try {
      for (const query of [
        'limit=201',
        'offset=-1',
        'limit=1.5',
        'limit=2&limit=3',
        'handoffId=',
      ]) {
        expect(
          (
            await fetch(`${instance.base}/operations/gasless-relayer/attempts?${query}`, {
              headers,
            })
          ).status,
        ).toBe(400);
      }
      expect(spy).not.toHaveBeenCalled();
      expect(
        (
          await fetch(
            `${instance.base}/operations/gasless-relayer/attempts?limit=8&offset=16&handoffId=h1`,
            { headers },
          )
        ).status,
      ).toBe(200);
      expect(spy).toHaveBeenCalledWith({ limit: 8, offset: 16, handoffId: 'h1' });
    } finally {
      await instance.close();
    }
  });

  it('reports an unwired diagnostics owner as unavailable, not empty', async () => {
    const instance = await start('admin', false);
    try {
      expect((await fetch(`${instance.base}/operations/diagnostics`, { headers })).status).toBe(
        503,
      );
      expect(
        (await fetch(`${instance.base}/operations/gasless-relayer/attempts`, { headers })).status,
      ).toBe(503);
    } finally {
      await instance.close();
    }
  });
});
