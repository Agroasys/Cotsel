/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Order escrow V2 exceptions and the close of one settlement version, from the HTTP request to what Treasury gets.
 */
import type { Express } from 'express';
import { Router } from 'express';
import { createApp } from '../src/app';
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import type { AuthSession } from '../src/core/authSessionClient';
import type { DownstreamServiceOrchestrator } from '../src/core/serviceOrchestrator';
import type { TreasuryReadReader } from '../src/core/treasuryReadService';
import { TreasuryWorkflowService } from '../src/core/treasuryWorkflowService';
import { createSchemaValidator } from '../src/openapi/contract';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createTreasuryRouter } from '../src/routes/treasury';
import { sendInProcessRequest } from './support/inProcessHttp';
import { freshStepUp } from './support/stepUp';
import { baseTestGatewayConfig } from './support/testConfig';
import { createTreasurySessionClient } from './support/treasurySessions';

const SIGNER = '0x00000000000000000000000000000000000000aa';
const audit = {
  reason: 'The agreement does not divide this fee',
  ticketRef: 'FIN-300',
  evidenceReferences: ['case-1', 'case-2'],
};
const resolution = {
  id: 5,
  order_v2_fee_event_id: 9,
  action: 'ADJUST',
  finding: null,
  components: [{ componentType: 'PLATFORM_FEE', amountRaw: '4000000' }],
  sweep_evidence: null,
  reason: audit.reason,
  evidence_reference: 'case-1, case-2',
  proposed_by: 'service:gateway::maker',
  created_at: '2026-12-29T08:00:00.000Z',
  decision: null,
  decided_by: null,
  note: null,
  decided_at: null,
};
const exception = {
  id: 9,
  chain_id: '31337',
  escrow_address: SIGNER,
  event_name: 'OrderRefunded',
  order_key: '0x01',
  sweep_batch_reference: null,
  sweep_receiver: null,
  amount_raw: '4000000',
  disposition: 'QUARANTINED',
  quarantine_reason: 'No signed division',
  tx_hash: '0x02',
  log_index: 0,
  log_identity_hash: '03',
  block_number: 7,
  block_hash: '0x04',
  occurred_at: '2026-12-29T08:00:00.000Z',
  orphaned_at: null,
  standing: 'QUARANTINED',
  held: false,
  resolutions: [resolution],
};
const scopeClose = {
  id: 3,
  accounting_period_id: 7,
  scope: 'V1',
  closed_by: 'service:gateway::closer',
  close_reason: audit.reason,
  closed_at: '2026-12-29T08:00:00.000Z',
};
const spec = loadOpenApiSpec();
const validates = (schema: string, payload: unknown) => {
  const validate = createSchemaValidator(spec, `#/components/schemas/${schema}`);
  expect({ valid: validate(payload), errors: validate.errors }).toEqual({
    valid: true,
    errors: null,
  });
};

function start(data: unknown, session: Partial<AuthSession> = {}, status = 200) {
  const fetch = jest.fn(async () =>
    Response.json(
      status < 400
        ? { success: true, data }
        : { success: false, error: 'CloseBlocked', message: 'An open exception' },
      { status },
    ),
  );
  const auditLogStore = createInMemoryAuditLogStore();
  const config = {
    ...baseTestGatewayConfig,
    enableMutations: true,
    writeAllowlist: ['uid-admin'],
    stepUpEnforcement: 'enforce' as const,
  };
  const router = Router().use(
    createTreasuryRouter({
      authSessionClient: createTreasurySessionClient('admin', session),
      config,
      treasuryReadService: {} as TreasuryReadReader,
      treasuryWorkflowService: new TreasuryWorkflowService(
        { fetch } as unknown as DownstreamServiceOrchestrator,
        auditLogStore,
      ),
    }),
  );
  const app: Express = createApp(config, {
    version: '0.1.0',
    commitSha: config.commitSha,
    buildTime: config.buildTime,
    readinessCheck: async () => [],
    extraRouter: router,
  });
  const send = (path: string, body?: object) =>
    sendInProcessRequest(app, {
      method: body ? 'POST' : 'GET',
      path: `/api/dashboard-gateway/v1/treasury${path}`,
      headers: { authorization: 'Bearer sess-admin', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { send, fetch, auditLogStore };
}

const PROPOSE = '/order-v2/fee-events/9/resolutions';
const DECIDE = '/order-v2/resolutions/5/decision';
const VOID = '/sweep-batches/11/void';
const CLOSE_V1 = '/accounting-periods/7/scopes/V1/close';
const proposal = { action: 'ADJUST', components: resolution.components, audit };
const decision = { decision: 'APPROVED', signerWallet: SIGNER, audit };

describe('order escrow V2 exceptions through the Gateway', () => {
  test('lists the exceptions of Treasury', async () => {
    const { send, fetch } = start([exception]);
    const response = await send('/order-v2/exceptions?limit=20&offset=40');
    expect(response.status).toBe(200);
    validates('TreasuryOrderV2ExceptionListResponse', response.json());
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({
        method: 'GET',
        path: '/api/treasury/v1/order-v2/exceptions',
        query: { limit: 20, offset: 40 },
      }),
    );
  });

  test('proposes with the audited reason and evidence, as the person of the session', async () => {
    validates('TreasuryProposeOrderV2ResolutionRequest', proposal);
    const { send, fetch, auditLogStore } = start(resolution);
    const response = await send(PROPOSE, { ...proposal, actor: 'someone else', reason: 'other' });
    expect(response.status).toBe(201);
    validates('TreasuryOrderV2ResolutionResponse', response.json());
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({
        path: '/api/treasury/v1/internal/order-v2/fee-events/9/resolutions',
        body: {
          action: 'ADJUST',
          finding: undefined,
          components: resolution.components,
          reason: audit.reason,
          evidenceReference: 'case-1, case-2',
          actor: 'uid-admin',
        },
      }),
    );
    expect(auditLogStore.entries).toMatchObject([
      { eventType: 'treasury.order_v2_resolution.proposed', actorUserId: 'uid-admin' },
    ]);
  });

  test.each([
    ['APPROVED', 'treasury.order_v2_resolution.approved'],
    ['REJECTED', 'treasury.order_v2_resolution.rejected'],
  ] as const)('records the decision %s with its registered signer', async (decided, eventType) => {
    const request = { ...decision, decision: decided };
    validates('TreasuryDecideOrderV2ResolutionRequest', request);
    const { send, fetch, auditLogStore } = start({ ...resolution, decision: decided });
    expect((await send(DECIDE, request)).status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({
        path: '/api/treasury/v1/internal/order-v2/resolutions/5/decision',
        body: { decision: decided, note: audit.reason, actor: 'uid-admin' },
      }),
    );
    expect(auditLogStore.entries).toMatchObject([
      { eventType, metadata: { signerPolicyResult: 'authorized' } },
    ]);
  });

  test('voids a batch with the audited reason and evidence, and its registered signer', async () => {
    const { send, fetch, auditLogStore } = start({ id: 11, status: 'VOID' });
    expect((await send(VOID, { signerWallet: SIGNER, audit })).status).toBe(200);
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({
        path: '/api/treasury/v1/internal/sweep-batches/11/void',
        body: {
          reason: audit.reason,
          evidenceReference: 'case-1, case-2',
          actor: 'uid-admin',
        },
      }),
    );
    expect(auditLogStore.entries).toMatchObject([
      {
        eventType: 'treasury.sweep_batch.voided',
        metadata: { signerPolicyResult: 'authorized' },
      },
    ]);
  });

  test('closes one settlement version, and passes the refusal of Treasury on', async () => {
    const { send, fetch, auditLogStore } = start(scopeClose);
    const response = await send(CLOSE_V1, { signerWallet: SIGNER, audit });
    expect(response.status).toBe(200);
    validates('TreasuryAccountingPeriodScopeCloseResponse', response.json());
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({
        path: '/api/treasury/v1/internal/accounting-periods/7/scopes/V1/close',
      }),
    );
    expect(auditLogStore.entries).toMatchObject([
      { eventType: 'treasury.accounting_period_scope.closed' },
    ]);

    const blocked = start(null, {}, 409);
    expect((await blocked.send(CLOSE_V1, { signerWallet: SIGNER, audit })).status).toBe(409);
    expect(blocked.auditLogStore.entries).toEqual([]);
  });

  test('reads the close packet of one settlement version', async () => {
    const { send, fetch } = start({});
    await send('/accounting-periods/7/close-packet?scope=V2');
    expect(fetch).toHaveBeenCalledWith(
      'treasury',
      expect.objectContaining({ query: { format: 'json', scope: 'V2' } }),
    );
  });

  test.each([
    ['an unknown decision', DECIDE, { ...decision, decision: 'FORCED' }],
    ['no action', PROPOSE, { audit }],
    ['no evidence', PROPOSE, { ...proposal, audit: { ...audit, evidenceReferences: [] } }],
    ['a void without evidence', VOID, { ...decision, audit: { ...audit, evidenceReferences: [] } }],
    ['components that are no list', PROPOSE, { ...proposal, components: 'all' }],
    ['a component without an amount', PROPOSE, { ...proposal, components: [{}] }],
    ['an event that is no number', '/order-v2/fee-events/x/resolutions', proposal],
    [
      'an unknown version',
      '/accounting-periods/7/scopes/ALL/close',
      { signerWallet: SIGNER, audit },
    ],
    ['an unknown version to read', '/accounting-periods/7/close-packet?scope=ALL', undefined],
  ])('refuses %s before Treasury is asked', async (_name, path, body) => {
    const { send, fetch } = start(resolution);
    expect((await send(path, body)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  const without = (capability: string): Partial<AuthSession> => ({
    capabilities: (
      ['treasury:read', 'treasury:prepare', 'treasury:approve', 'treasury:close'] as const
    ).filter((held) => held !== capability),
  });
  test.each([
    ['a proposal without the capability', PROPOSE, proposal, without('treasury:prepare')],
    ['a decision without the capability', DECIDE, decision, without('treasury:approve')],
    ['a decision without a registered signer', DECIDE, decision, { signerAuthorizations: [] }],
    [
      'a decision by another wallet',
      DECIDE,
      { ...decision, signerWallet: `0x${'9'.repeat(40)}` },
      {},
    ],
    ['a decision after an old sign-in', DECIDE, decision, { authentication: freshStepUp(3600) }],
    ['a void without the capability', VOID, decision, without('treasury:approve')],
    ['a void without a registered signer', VOID, decision, { signerAuthorizations: [] }],
    ['a close without the capability', CLOSE_V1, decision, without('treasury:close')],
    ['a close without a registered signer', CLOSE_V1, decision, { signerAuthorizations: [] }],
  ])('forbids %s', async (_name, path, body, session) => {
    const { send, fetch, auditLogStore } = start(resolution, session as Partial<AuthSession>);
    expect((await send(path, body)).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    expect(auditLogStore.entries.filter(({ status }) => status === 'success')).toEqual([]);
  });
});
