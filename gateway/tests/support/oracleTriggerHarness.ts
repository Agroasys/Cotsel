/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app';
import { createInMemoryAuditLogStore } from '../../src/core/auditLogStore';
import type { AuthSession } from '../../src/core/authSessionClient';
import { createInMemoryIdempotencyStore } from '../../src/core/idempotencyStore';
import { OracleSettlementProgressionService } from '../../src/core/oracleSettlementProgressionService';
import { OracleTriggerOperations } from '../../src/core/oracleTriggerOperations';
import type { OrchestratedRequestOptions } from '../../src/core/serviceOrchestrator';
import type { SettlementService } from '../../src/core/settlementService';
import type { SettlementHandoffRecord, SettlementStore } from '../../src/core/settlementStore';
import { createOperationsRouter } from '../../src/routes/operations';
import { fundedBindingFixture } from '../helpers/settlementExecutionBindingFixtures';
import { sendInProcessRequest } from './inProcessHttp';
import { freshStepUp } from './stepUp';
import { createSchemaValidator } from '../../src/openapi/contract';
import { loadOpenApiSpec } from '../../src/openapi/spec';
import { baseTestGatewayConfig } from './testConfig';

export const PHASE = 'initial_release_after_custody_and_documents';
export const AT = '2026-12-28T08:00:00.000Z';
export const TX = `0x${'a'.repeat(64)}`;
type Row = Record<string, unknown> & { id: number; status: string; idempotencyKey: string };

export function trigger(id: number, overrides: Record<string, unknown> = {}): Row {
  return {
    id,
    tradeId: '9001',
    triggerType: 'RELEASE_STAGE_1',
    status: 'PENDING_APPROVAL',
    actionKey: 'RELEASE_STAGE_1:9001',
    requestId: `req-${id}`,
    idempotencyKey: `RELEASE_STAGE_1:9001:req-${id}`,
    attemptCount: 0,
    txHash: null,
    blockNumber: null,
    confirmationStage: null,
    errorType: null,
    lastError: null,
    createdAt: AT,
    updatedAt: AT,
    submittedAt: null,
    confirmedAt: null,
    dispatchStartedAt: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
    fundedBinding: fundedBindingFixture(PHASE),
    signerScope: 'must-not-leave-the-gateway',
    ...overrides,
  };
}

const spec = loadOpenApiSpec();
export const matches = (schema: string) =>
  createSchemaValidator(spec, `#/components/schemas/OracleTrigger${schema}Response`);

interface Reply {
  data: Record<string, unknown> & {
    items: unknown[];
    checks: { name: string; state: string; detail: string }[];
  };
  error: { details: { sent: boolean; reason: string; checks: { name: string; detail: string }[] } };
}

/** Keeps its own state, so a lost reply can still be read back. */
class FakeOracle {
  readonly sent: OrchestratedRequestOptions[] = [];
  /** Runs instead of the normal answer, after the state has changed. */
  reply: (() => Response) | null = null;
  readable = true;

  constructor(public rows: Row[]) {}

  fetch = async (service: string, options: OrchestratedRequestOptions): Promise<Response> => {
    expect(service).toBe('oracle');
    if (options.method === 'GET') {
      if (!this.readable) throw new Error('connection refused at http://oracle.internal');
      const query = options.query as Record<string, string | number | undefined>;
      const rows = this.rows.filter(
        (row) =>
          (!query.status || row.status === query.status) &&
          (!query.tradeId || row.tradeId === query.tradeId),
      );
      const offset = Number(query.offset);
      return Response.json({
        success: true,
        data: { items: rows.slice(offset, offset + Number(query.limit)) },
      });
    }
    this.sent.push(options);
    const body = options.body as Record<string, string>;
    const row = this.apply(options.path!.split('/').pop()!, body);
    if (this.reply) return this.reply();
    if (!row) return Response.json({ message: 'The reviewed trigger changed' }, { status: 409 });
    return Response.json(
      { success: row.status === 'SUBMITTED', ...row },
      { status: row.status === 'REJECTED' ? 409 : 200 },
    );
  };

  private apply(action: string, body: Record<string, string>): Row | null {
    const submitted = { status: 'SUBMITTED', txHash: TX, blockNumber: 5, submittedAt: AT };
    if (action === 'redrive') {
      const latest = this.rows[this.rows.length - 1];
      if (latest.idempotencyKey !== body.expectedIdempotencyKey) return null;
      const created = trigger(latest.id + 1, {
        ...submitted,
        requestId: body.requestId,
      });
      this.rows.push(created);
      return created;
    }
    const row = this.rows.find((item) => item.idempotencyKey === body.idempotencyKey)!;
    if (row.status === 'PENDING_APPROVAL') {
      Object.assign(
        row,
        action === 'approve'
          ? { ...submitted, approvedBy: body.actor, approvedAt: AT }
          : {
              status: 'REJECTED',
              rejectedBy: body.actor,
              rejectedAt: AT,
              rejectionReason: body.reason,
            },
      );
    }
    return row;
  }
}

export function harness(rows: Row[], { phase = PHASE, currentEscrow = '1' } = {}) {
  const oracle = new FakeOracle(rows);
  const auditLogStore = createInMemoryAuditLogStore();
  const compliance = {
    getTradeStatus: jest.fn().mockResolvedValue(null),
    getLatestDecision: jest.fn().mockResolvedValue(null),
  };
  const recordExecutionEvent = jest.fn().mockResolvedValue({});
  const session: AuthSession = {
    accountId: 'account-admin',
    userId: 'uid-admin',
    walletAddress: null,
    role: 'admin',
    capabilities: ['operations:replay'],
    signerAuthorizations: [],
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    authentication: freshStepUp(),
  };
  const config = {
    ...baseTestGatewayConfig,
    enableMutations: true,
    writeAllowlist: ['account-admin'],
    oracleOperatorAllowlist: ['account-admin'] as string[] | undefined,
  };
  const record = {
    handoffId: 'sth-42',
    tradeId: '9001',
    phase,
    executionBinding: fundedBindingFixture(phase),
    sourceApiKeyId: 'platform-main',
    platformHandoffId: '42',
    txHash: null as string | null,
    ricardianHash: `0x${'5'.repeat(64)}`,
    reconciliationStatus: 'pending',
  } as unknown as SettlementHandoffRecord;
  const settlementStore = {
    listHandoffs: jest.fn().mockResolvedValue({ items: [record], total: 1, sourceFreshAt: AT }),
  } as unknown as SettlementStore;
  const progression = new OracleSettlementProgressionService(
    settlementStore,
    oracle as never,
    { recordExecutionEvent } as unknown as SettlementService,
    compliance,
    () => new Date(AT),
    {
      chainId: 31337,
      escrowAddress: `0x${currentEscrow.repeat(40)}`,
      usdcAddress: `0x${'2'.repeat(40)}`,
      retainedSettlementRails: [
        {
          chainId: 31337,
          escrowAddress: `0x${'1'.repeat(40)}`,
          usdcAddress: `0x${'2'.repeat(40)}`,
          executionOracleBaseUrl: 'http://retained-oracle.internal',
        },
      ] as never,
    },
  );
  const app = createApp(config, {
    version: 'test',
    commitSha: 'test',
    buildTime: config.buildTime,
    readinessCheck: async () => [],
    extraRouter: createOperationsRouter({
      config,
      authSessionClient: {
        resolveSession: async () => ({ ...session }),
        checkReadiness: jest.fn(),
      },
      operationsSummaryService: { getOperationsSummary: jest.fn() },
      idempotencyStore: createInMemoryIdempotencyStore(),
      auditLogStore,
      oracleTriggerOperator: new OracleTriggerOperations(
        oracle as never,
        { settlementStore, complianceStore: compliance, progression },
        auditLogStore,
      ),
    }),
  });
  const send = async (method: string, path: string, body?: unknown, key: string = randomUUID()) => {
    const response = await sendInProcessRequest(app, {
      method,
      path: `/api/dashboard-gateway/v1/operations/oracle-triggers${path}`,
      headers: {
        authorization: 'Bearer session',
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: response.json() as Reply, text: response.text };
  };
  return {
    oracle,
    record,
    auditLogStore,
    compliance,
    recordExecutionEvent,
    session,
    config,
    read: (path = '') => send('GET', path),
    act: (action: string, id = 1, body: unknown = order(action), key?: string) =>
      send('POST', `/9001/${id}/${action}`, body, key),
    outcomes: () =>
      auditLogStore.entries
        .filter(({ eventType }) => eventType.startsWith('oracle.trigger.'))
        .map(({ eventType, status }) => `${eventType}:${status}`),
  };
}

export type Harness = ReturnType<typeof harness>;

export const order = (action: string) => ({
  audit: {
    reason: 'Checked the incident packet for this trade.',
    ticketRef: 'INC-31',
    evidenceReferences: ['https://evidence.example.test/INC-31'],
  },
  ...(action === 'redrive' && { decidedBy: 'On-call engineer' }),
});
export const exhausted = (id: number) =>
  trigger(id, { status: 'EXHAUSTED_NEEDS_REDRIVE', attemptCount: 3, errorType: 'NETWORK' });
