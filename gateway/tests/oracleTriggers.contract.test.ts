/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app';
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import type { AuthSession } from '../src/core/authSessionClient';
import { createInMemoryIdempotencyStore } from '../src/core/idempotencyStore';
import { OracleSettlementProgressionService } from '../src/core/oracleSettlementProgressionService';
import { OracleTriggerOperations } from '../src/core/oracleTriggerOperations';
import type { OrchestratedRequestOptions } from '../src/core/serviceOrchestrator';
import type { SettlementService } from '../src/core/settlementService';
import type { SettlementHandoffRecord, SettlementStore } from '../src/core/settlementStore';
import { createOperationsRouter } from '../src/routes/operations';
import { fundedBindingFixture } from './helpers/settlementExecutionBindingFixtures';
import { sendInProcessRequest } from './support/inProcessHttp';
import { freshStepUp } from './support/stepUp';
import { createSchemaValidator } from '../src/openapi/contract';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { baseTestGatewayConfig } from './support/testConfig';

const PHASE = 'initial_release_after_custody_and_documents';
const AT = '2026-12-28T08:00:00.000Z';
const TX = `0x${'a'.repeat(64)}`;
type Row = Record<string, unknown> & { id: number; status: string; idempotencyKey: string };

function trigger(id: number, overrides: Record<string, unknown> = {}): Row {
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
const matches = (schema: string) =>
  createSchemaValidator(spec, `#/components/schemas/OracleTrigger${schema}Response`);

interface Reply {
  data: Record<string, unknown> & {
    items: unknown[];
    checks: { name: string; state: string; detail: string }[];
  };
  error: { details: { reason: string; checks: { name: string; detail: string }[] } };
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
      const created = trigger(latest.id + 1, submitted);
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

function harness(rows: Row[], { phase = PHASE, currentEscrow = '1' } = {}) {
  const oracle = new FakeOracle(rows);
  const auditLogStore = createInMemoryAuditLogStore();
  const compliance = { getTradeStatus: jest.fn().mockResolvedValue(null) };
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

type Harness = ReturnType<typeof harness>;

const order = (action: string) => ({
  audit: {
    reason: 'Checked the incident packet for this trade.',
    ticketRef: 'INC-31',
    evidenceReferences: ['https://evidence.example.test/INC-31'],
  },
  ...(action === 'redrive' && { decidedBy: 'On-call engineer' }),
});
const exhausted = (id: number) =>
  trigger(id, { status: 'EXHAUSTED_NEEDS_REDRIVE', attemptCount: 3, errorType: 'NETWORK' });

describe('Oracle trigger reads', () => {
  it('lists one page without the instruction, key or signer', async () => {
    const h = harness([trigger(1), trigger(2), trigger(3)]);
    const page = await h.read('?limit=2');
    expect(page.status).toBe(200);
    expect(matches('List')(page.body)).toBe(true);
    expect(page.body.data.items).toHaveLength(2);
    expect(page.body.data.pagination).toEqual({ limit: 2, offset: 0, hasMore: true });
    expect(page.text).not.toMatch(/must-not-leave|fundedBinding|idempotencyKey/);
  });

  it('shows the evidence checks and the permitted actions', async () => {
    const review = await harness([trigger(1)]).read('/9001/1');
    expect(matches('Review')(review.body)).toBe(true);
    expect(review.body.data).toMatchObject({
      handoffId: 'sth-42',
      allowedActions: ['approve', 'reject'],
    });
    expect(review.body.data.checks.map((check) => [check.name, check.state])).toEqual([
      ['latest_trigger', 'passed'],
      ['first_decision', 'passed'],
      ['nothing_sent', 'passed'],
      ['funded_instruction', 'passed'],
      ['compliance_clear', 'passed'],
    ]);
  });

  it('separates an unavailable Oracle, a missing trigger and a bad filter', async () => {
    const h = harness([trigger(1)]);
    expect((await h.read('/9001/99')).status).toBe(404);
    expect((await h.read('?status=NOPE')).status).toBe(400);
    expect((await h.read('?tradeId=abc')).status).toBe(400);
    h.oracle.readable = false;
    const down = await h.read();
    expect(down.status).toBe(503);
    expect(down.text).not.toContain('oracle.internal');
  });
});

describe('Oracle trigger commands', () => {
  it('approves as the session account and records the handoff and the audit', async () => {
    const h = harness([trigger(1)]);
    const result = await h.act('approve', 1, { ...order('approve'), actor: 'someone-else' });

    expect(result.status).toBe(202);
    expect(matches('Command')(result.body)).toBe(true);
    expect(result.body.data).toMatchObject({
      outcome: 'submitted',
      handoffRecorded: true,
      trigger: { id: 1, status: 'SUBMITTED', approvedBy: 'account:account-admin' },
    });
    expect(h.oracle.sent[0]).toMatchObject({
      path: '/api/oracle/approve',
      retryBudget: 0,
      readOnly: false,
      body: { idempotencyKey: 'RELEASE_STAGE_1:9001:req-1', actor: 'account:account-admin' },
    });
    expect(h.recordExecutionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ handoffId: 'sth-42', eventType: 'submitted', txHash: TX }),
    );
    expect(h.outcomes()).toEqual([
      'oracle.trigger.approve:requested',
      'oracle.trigger.approve:submitted',
    ]);
    expect([...h.auditLogStore.entries].pop()).toMatchObject({
      actorId: 'account:account-admin',
      metadata: { ticketRef: 'INC-31', transactionHash: TX },
    });
  });

  it.each([
    ['is not on the operator list', (h: Harness) => (h.config.oracleOperatorAllowlist = [])],
    ['has no configured list', (h: Harness) => (h.config.oracleOperatorAllowlist = undefined)],
    ['is not an administrator', (h: Harness) => (h.session.role = 'buyer')],
    ['may not write', (h: Harness) => (h.config.writeAllowlist = [])],
    ['has an old step-up', (h: Harness) => (h.session.authentication = freshStepUp(3_600))],
  ])('sends nothing when the account %s', async (_label, change) => {
    for (const action of ['approve', 'reject', 'redrive']) {
      const h = harness([action === 'redrive' ? exhausted(1) : trigger(1)]);
      change(h);
      expect((await h.act(action)).status).toBe(403);
      expect(h.oracle.sent).toEqual([]);
    }
  });

  it('requires evidence and, for a re-drive, the person who decided', async () => {
    const h = harness([exhausted(1)]);
    const { audit } = order('redrive');
    expect((await h.act('redrive', 1, { audit })).status).toBe(400);
    expect(
      (await h.act('redrive', 1, { audit: { ...audit, evidenceReferences: [] }, decidedBy: 'x' }))
        .status,
    ).toBe(400);
    expect(h.oracle.sent).toEqual([]);
  });

  it.each([
    [
      'compliance blocked the trade after the operator opened it',
      (h: Harness) =>
        h.compliance.getTradeStatus.mockResolvedValue({
          oracleProgressionBlocked: true,
          currentResult: 'ALLOW',
        }),
      409,
      'compliance_clear',
    ],
    [
      'the latest compliance decision is a denial',
      (h: Harness) =>
        h.compliance.getTradeStatus.mockResolvedValue({
          oracleProgressionBlocked: false,
          currentResult: 'DENY',
        }),
      409,
      'compliance_clear',
    ],
    [
      'compliance cannot be read',
      (h: Harness) => h.compliance.getTradeStatus.mockRejectedValue(new Error('down')),
      503,
      'compliance_clear',
    ],
    [
      'the instruction differs from the handoff',
      (h: Harness) =>
        (h.oracle.rows[0].fundedBinding = {
          ...fundedBindingFixture(PHASE),
          fundingBlockNumber: '101',
        }),
      409,
      'funded_instruction',
    ],
    [
      'a legacy trigger has no instruction',
      (h: Harness) => (h.oracle.rows[0].fundedBinding = null),
      409,
      'funded_instruction',
    ],
    [
      'the same action was rejected before',
      (h: Harness) => h.oracle.rows.unshift(trigger(0, { status: 'REJECTED', rejectedAt: AT })),
      409,
      'first_decision',
    ],
    [
      'the history of the trade is too long to check',
      (h: Harness) =>
        h.oracle.rows.push(
          ...Array.from({ length: 199 }, (_, index) =>
            trigger(index + 2, { actionKey: `OTHER:${index}`, status: 'CONFIRMED' }),
          ),
        ),
      409,
      'first_decision',
    ],
  ])('refuses approval but allows rejection when %s', async (_label, change, status, check) => {
    const h = harness([trigger(1)]);
    change(h);
    const refused = await h.act('approve');
    expect(refused.status).toBe(status);
    expect(refused.body.error.details.checks.map((item) => item.name)).toEqual([check]);
    expect(h.oracle.sent).toEqual([]);
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();

    const rejected = await h.act('reject');
    expect(rejected.status).toBe(202);
    expect(rejected.body.data).toMatchObject({ outcome: 'rejected', handoffRecorded: null });
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['final_release_after_notice_deadline', 'FINALIZE_TRADE', /settlement_activation_blocked/],
    [
      'final_release_after_inspection_acceptance',
      'FINALIZE_AFTER_INSPECTION_ACCEPTANCE',
      /Buyer-signed/,
    ],
    ['inspection_available_standard', 'CONFIRM_ARRIVAL', /does not match/],
  ])('never approves or re-drives %s through %s', async (phase, triggerType, reason) => {
    const fields = { triggerType, fundedBinding: fundedBindingFixture(phase) };
    const pending = harness([trigger(1, fields)], { phase });
    const refused = await pending.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.checks[0].detail).toMatch(reason);
    expect((await pending.act('reject')).status).toBe(202);

    const failed = harness([trigger(1, { ...fields, status: 'EXHAUSTED_NEEDS_REDRIVE' })], {
      phase,
    });
    expect((await failed.act('redrive')).status).toBe(409);
    expect(failed.oracle.sent).toEqual([]);
  });

  it('refuses a trade of an earlier deployment', async () => {
    const h = harness([trigger(1)], { currentEscrow: '9' });
    const refused = await h.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.checks[0].detail).toMatch(/earlier deployment/);
    expect(h.oracle.sent).toEqual([]);
  });

  it('re-drives the reviewed trigger once', async () => {
    const h = harness([exhausted(1)]);
    const result = await h.act('redrive');
    expect(result.body.data).toMatchObject({ outcome: 'submitted', trigger: { id: 2 } });
    expect(h.oracle.sent[0].body).toMatchObject({
      expectedIdempotencyKey: 'RELEASE_STAGE_1:9001:req-1',
      triggerType: 'RELEASE_STAGE_1',
    });
    expect((await h.act('redrive')).status).toBe(409);
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['an earlier attempt also ran out', () => [exhausted(1), exhausted(2)], 2],
    [
      'a dispatch has started',
      () => [trigger(1, { status: 'EXHAUSTED_NEEDS_REDRIVE', dispatchStartedAt: AT })],
      1,
    ],
    ['a newer trigger exists', () => [exhausted(1), trigger(2, { status: 'CONFIRMED' })], 1],
    ['it is a permanent failure', () => [trigger(1, { status: 'TERMINAL_FAILURE' })], 1],
  ])('refuses a re-drive when %s', async (_label, rows, id) => {
    const h = harness(rows());
    expect((await h.act('redrive', id)).status).toBe(409);
    expect(h.oracle.sent).toEqual([]);
  });

  it('reads the trigger back after a timeout and never sends again', async () => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () => {
      throw new Error('timed out');
    };
    const key = randomUUID();
    const result = await h.act('approve', 1, order('approve'), key);
    expect(result.body.data).toMatchObject({
      outcome: 'submitted',
      handoffRecorded: true,
      trigger: { txHash: TX },
    });
    const repeated = await h.act('approve', 1, order('approve'), key);
    expect(repeated.body.data).toEqual(result.body.data);
    expect(h.oracle.sent).toHaveLength(1);
  });

  it.each([
    ['approve', () => trigger(1)],
    ['redrive', () => exhausted(1)],
  ])('reports %s as unknown when nothing can be proved', async (action, row) => {
    const h = harness([row()]);
    h.oracle.reply = () => {
      h.oracle.rows = [row()];
      throw new Error('timed out');
    };
    const result = await h.act(action);
    expect(result.status).toBe(202);
    expect(result.body.data).toMatchObject({ outcome: 'unknown', handoffRecorded: null });
    expect(h.recordExecutionEvent).not.toHaveBeenCalled();

    const unreadable = harness([row()]);
    unreadable.oracle.reply = () => {
      unreadable.oracle.readable = false;
      return new Response('gateway error', { status: 502 });
    };
    expect((await unreadable.act(action)).body.data).toMatchObject({
      outcome: 'unknown',
      trigger: null,
    });
  });

  it.each([
    ['EXECUTING', 202, 'unknown'],
    ['EXHAUSTED_NEEDS_REDRIVE', 503, 'exhausted'],
    ['TERMINAL_FAILURE', 422, 'failed'],
  ])('reads %s from the Oracle status, not from HTTP %i', async (status, http, outcome) => {
    const h = harness([trigger(1)]);
    h.oracle.reply = () =>
      Response.json({ status, idempotencyKey: h.oracle.rows[0].idempotencyKey }, { status: http });
    expect((await h.act('approve')).body.data).toMatchObject({ outcome, handoffRecorded: null });
    expect(h.oracle.sent).toHaveLength(1);
  });

  it('keeps an Oracle refusal and another decision apart from success', async () => {
    const paused = harness([trigger(1)]);
    paused.oracle.reply = () => Response.json({ message: 'Trade 9001 is paused' }, { status: 400 });
    const refused = await paused.act('approve');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('Trade 9001 is paused');
    expect(paused.outcomes()).toEqual([
      'oracle.trigger.approve:requested',
      'oracle.trigger.approve:refused',
    ]);

    const raced = harness([trigger(1)]);
    raced.oracle.reply = () => Response.json({ status: 'REJECTED' }, { status: 409 });
    expect((await raced.act('approve')).status).toBe(409);
    raced.oracle.rows = [trigger(1)];
    raced.oracle.reply = () => Response.json({ status: 'SUBMITTED' });
    expect((await raced.act('reject')).status).toBe(409);
    expect(raced.recordExecutionEvent).not.toHaveBeenCalled();
  });

  it('sends nothing when the intent cannot be audited', async () => {
    const h = harness([trigger(1)]);
    const append = h.auditLogStore.append.bind(h.auditLogStore);
    h.auditLogStore.append = async (entry) => {
      if (entry.eventType === 'oracle.trigger.approve') throw new Error('audit store is down');
      return append(entry);
    };
    expect((await h.act('approve')).status).toBe(500);
    expect(h.oracle.sent).toEqual([]);
  });

  it('says so when a sent transaction could not be recorded on the handoff', async () => {
    const h = harness([trigger(1)]);
    h.recordExecutionEvent.mockRejectedValue(new Error('database is down'));
    const result = await h.act('approve');
    expect(result.status).toBe(202);
    expect(result.body.data).toMatchObject({ outcome: 'submitted', handoffRecorded: false });
  });
});
