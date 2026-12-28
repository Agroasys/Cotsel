/** SPDX-License-Identifier: Apache-2.0 */
import { createApp } from '../src/app';
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import type { AuthSession, AuthSessionClient } from '../src/core/authSessionClient';
import type { GaslessSettlementExecutionService } from '../src/core/gaslessSettlementExecutionService';
import { createInMemoryIdempotencyStore } from '../src/core/idempotencyStore';
import { createOperationsRouter } from '../src/routes/operations';
import { createSchemaValidator, hasOperation } from '../src/openapi/contract';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { sendInProcessRequest } from './support/inProcessHttp';
import { freshStepUp } from './support/stepUp';
import { baseTestGatewayConfig } from './support/testConfig';

const id = 'a1234567-1234-5123-8123-123456789abc';
const path = `/api/dashboard-gateway/v1/operations/create-trade-commands/${id}`;
const listPath = '/api/dashboard-gateway/v1/operations/create-trade-commands';
const body = { generation: '1', reason: 'simulation_restored', evidenceReference: 'incident/123' };
const observation = {
  commandId: id,
  handoffId: 'handoff',
  requestId: 'request',
  state: 'dead_letter',
  generation: '1',
  attempts: 3,
  transactionHash: null,
  outcomeStatus: null,
  currentOutcomeHash: null,
  currentOutcomeFailure: null,
  failureCode: 'pre_signing_unavailable',
  updatedAt: new Date('2026-12-04T00:00:00Z'),
};

function harness() {
  const session: AuthSession = {
    accountId: 'account-admin',
    userId: 'uid-admin',
    walletAddress: '0x00000000000000000000000000000000000000aa',
    role: 'admin',
    capabilities: ['operations:replay'],
    signerAuthorizations: [],
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    authentication: freshStepUp(10),
  };
  const inspect = jest.fn(async () => observation);
  const list = jest.fn(async () => [observation, { ...observation, state: 'unknown' }]);
  const redrive = jest.fn(async () => ({ ...observation, state: 'pending', generation: '2' }));
  const config = { ...baseTestGatewayConfig, enableMutations: true, writeAllowlist: ['uid-admin'] };
  const store = createInMemoryIdempotencyStore();
  const createPending = jest.spyOn(store, 'createPending');
  const options = {
    config,
    authSessionClient: {
      resolveSession: jest.fn(async () => ({ ...session })),
      checkReadiness: jest.fn(),
    } satisfies AuthSessionClient,
    operationsSummaryService: { getOperationsSummary: jest.fn() },
    gaslessSettlementService: {
      createTradeCommands: { inspect, list, redrive },
    } as unknown as GaslessSettlementExecutionService,
    idempotencyStore: store,
    auditLogStore: createInMemoryAuditLogStore(),
  };
  const app = createApp(config, {
    version: 'test',
    commitSha: 'test',
    buildTime: config.buildTime,
    readinessCheck: async () => [],
    extraRouter: createOperationsRouter(options),
  });
  const request = (
    method: 'GET' | 'POST',
    payload?: unknown,
    headers: Record<string, string> = {
      Authorization: 'Bearer operator-session',
      'Idempotency-Key': 'key-646',
    },
    readPath = path,
  ) =>
    sendInProcessRequest(app, {
      method,
      path: method === 'GET' ? readPath : `${path}/redrive`,
      headers: { ...headers, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
  const requestList = (query = '', headers?: Record<string, string>) =>
    request('GET', undefined, headers, `${listPath}${query}`);
  return { session, inspect, list, redrive, request, requestList, createPending, config };
}

describe('create-trade recovery operator routes', () => {
  test('requires operator read and returns only a documented sanitized observation', async () => {
    const h = harness();
    expect((await h.request('GET', undefined, {})).status).toBe(401);
    h.session.role = 'buyer';
    expect((await h.request('GET')).status).toBe(403);
    expect(h.inspect).not.toHaveBeenCalled();
    h.session.role = 'admin';
    h.inspect.mockResolvedValueOnce({
      ...observation,
      input: { authorization: 'fixture-must-not-leak' },
      requestPayload: 'fixture-must-not-leak',
    } as typeof observation);
    const response = await h.request('GET');
    expect(response.status).toBe(200);
    const payload = response.json<{ data: Record<string, unknown> }>();
    expect(payload.data).not.toHaveProperty('requestPayload');
    expect(payload.data).not.toHaveProperty('input');
    const spec = loadOpenApiSpec();
    expect(hasOperation(spec, 'get', '/operations/create-trade-commands/{commandId}')).toBe(true);
    expect(
      hasOperation(spec, 'post', '/operations/create-trade-commands/{commandId}/redrive'),
    ).toBe(true);
    const validate = createSchemaValidator(spec, '#/components/schemas/CreateTradeCommandResponse');
    expect(validate(payload)).toBe(true);
  });

  test('lists one bounded, sanitized page for operator readers only', async () => {
    const h = harness();
    expect((await h.requestList('', {})).status).toBe(401);
    h.session.role = 'buyer';
    expect((await h.requestList()).status).toBe(403);
    h.session.role = 'admin';
    for (const query of ['?unresolved=yes', '?limit=0', '?limit=201', '?offset=-1']) {
      expect((await h.requestList(query)).status).toBe(400);
    }
    expect(h.list).not.toHaveBeenCalled();
    h.list.mockResolvedValueOnce([
      { ...observation, requestPayload: 'fixture-must-not-leak' } as typeof observation,
      observation,
    ]);
    const response = await h.requestList('?unresolved=true&limit=1&offset=4');
    expect(response.status).toBe(200);
    expect(h.list).toHaveBeenCalledWith({ unresolvedOnly: true, limit: 2, offset: 4 });
    const payload = response.json<{ data: { items: unknown[]; pagination: unknown } }>();
    expect(payload.data.items).toHaveLength(1);
    expect(payload.data.pagination).toEqual({ limit: 1, offset: 4, hasMore: true });
    expect(JSON.stringify(payload)).not.toContain('fixture-must-not-leak');
    const validate = createSchemaValidator(
      loadOpenApiSpec(),
      '#/components/schemas/CreateTradeCommandListResponse',
    );
    expect(validate(payload)).toBe(true);
  });

  test('requires write access, replay capability, fresh step-up and idempotency before redrive', async () => {
    const h = harness();
    h.config.writeAllowlist = [];
    expect((await h.request('POST', body)).status).toBe(403);
    h.config.writeAllowlist = ['uid-admin'];
    h.session.capabilities = [];
    expect((await h.request('POST', body)).status).toBe(403);
    h.session.capabilities = ['operations:replay'];
    h.session.authentication = freshStepUp(360);
    expect((await h.request('POST', body)).status).toBe(403);
    expect(h.createPending).not.toHaveBeenCalled();
    h.session.authentication = freshStepUp(10);
    expect(
      (await h.request('POST', body, { Authorization: 'Bearer operator-session' })).status,
    ).toBe(400);
    expect(h.redrive).not.toHaveBeenCalled();
  });

  test('rejects spoofed actor and binds a same-key retry to one server-derived actor', async () => {
    const h = harness();
    expect((await h.request('POST', { ...body, actor: 'account:spoofed' })).status).toBe(400);
    expect(h.redrive).not.toHaveBeenCalled();
    const first = await h.request('POST', body, {
      Authorization: 'Bearer operator-session',
      'Idempotency-Key': 'good-key',
    });
    expect(first.status).toBe(202);
    const second = await h.request('POST', body, {
      Authorization: 'Bearer operator-session',
      'Idempotency-Key': 'good-key',
    });
    expect(second.status).toBe(202);
    expect(second.json()).toEqual(first.json());
    expect(h.redrive).toHaveBeenCalledTimes(1);
    expect(h.redrive).toHaveBeenCalledWith({
      ...body,
      commandId: id,
      actor: 'account:account-admin',
    });
    const validate = createSchemaValidator(
      loadOpenApiSpec(),
      '#/components/schemas/CreateTradeCommandNullableResponse',
    );
    expect(validate(first.json())).toBe(true);
    expect(
      (
        await h.request(
          'POST',
          { ...body, reason: 'changed' },
          { Authorization: 'Bearer operator-session', 'Idempotency-Key': 'good-key' },
        )
      ).status,
    ).toBe(409);
  });
});
