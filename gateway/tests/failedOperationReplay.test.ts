/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import { ComplianceService } from '../src/core/complianceService';
import { createInMemoryComplianceStore } from '../src/core/complianceStore';
import { createPassthroughComplianceWriteStore } from '../src/core/complianceWriteStore';
import {
  GatewayErrorHandlerWorkflow,
  GatewayFailedOperationReplayer,
  type ComplianceControlReplaySpec,
  type ComplianceDecisionReplaySpec,
} from '../src/core/errorHandlerWorkflow';
import { createInMemoryFailedOperationStore } from '../src/core/failedOperationStore';
import type { SettlementCallbackDispatcher } from '../src/core/settlementCallbackDispatcher';
import type { SettlementCallbackDeliveryRecord } from '../src/core/settlementStoreTypes';
import { GatewayError } from '../src/errors';
import type { GatewayPrincipal } from '../src/middleware/auth';

const principal: GatewayPrincipal = {
  sessionReference: 'session-compliance',
  session: {
    accountId: 'account-compliance',
    userId: 'uid-compliance',
    walletAddress: '0x00000000000000000000000000000000000000aa',
    role: 'admin',
    capabilities: ['compliance:write'],
    signerAuthorizations: [],
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  },
  gatewayRoles: ['operator:read', 'operator:write'],
  operatorActionCapabilities: ['compliance:write'],
  treasuryCapabilities: [],
  writeEnabled: true,
};
const audit = {
  reason: 'Recorded compliance operation.',
  evidenceLinks: [{ kind: 'ticket' as const, uri: 'https://tickets.example.test/INC-1' }],
  ticketRef: 'INC-1',
};
const requestContext = { requestId: 'request-1', correlationId: 'correlation-1', startedAtMs: 0 };

function decision(result: 'ALLOW' | 'DENY'): ComplianceDecisionReplaySpec['payload'] {
  return {
    tradeId: 'TRD-1',
    decisionType: 'KYT',
    result,
    reasonCode: result === 'ALLOW' ? 'CMP_KYT_CLEAR' : 'CMP_PROVIDER_UNAVAILABLE',
    provider: 'provider',
    providerRef: 'provider-reference',
    subjectId: 'subject',
    subjectType: 'counterparty',
    riskLevel: 'high',
    overrideWindowEndsAt: null,
    correlationId: 'correlation-1',
    attestation: null,
    audit,
  } as ComplianceDecisionReplaySpec['payload'];
}
const control = {
  tradeId: 'TRD-1',
  reasonCode: 'CMP_PROVIDER_UNAVAILABLE',
  decisionId: null,
  audit,
};

function complianceHarness() {
  const store = createInMemoryComplianceStore();
  const service = new ComplianceService(
    store,
    createPassthroughComplianceWriteStore(store, createInMemoryAuditLogStore()),
  );
  const failedOperations = createInMemoryFailedOperationStore();
  const workflow = new GatewayErrorHandlerWorkflow(failedOperations);
  const live = { principal, requestContext, routePath: '/compliance', idempotencyKey: 'live' };
  return {
    service,
    failedOperations,
    live,
    replayer: new GatewayFailedOperationReplayer(
      failedOperations,
      service,
      {} as SettlementCallbackDispatcher,
    ),
    async capture(
      replaySpec: ComplianceDecisionReplaySpec | ComplianceControlReplaySpec,
      startedAtMs = Date.now(),
    ) {
      const record = await workflow.captureFailure({
        operationType: replaySpec.type,
        operationKey: 'original',
        targetService: 'gateway_compliance_write',
        route: '/compliance',
        method: 'POST',
        requestContext: { ...requestContext, startedAtMs },
        idempotencyKey: 'original',
        principal,
        replaySpec,
        error: new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Compliance write unavailable'),
      });
      if (!record) throw new Error('Expected a failed operation');
      return record.failedOperationId;
    },
  };
}

describe('compliance replay cannot override a newer compliance state', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-28T10:00:00.000Z') }));
  afterEach(() => jest.useRealTimers());

  test('an old resume cannot lift a hold placed after it failed', async () => {
    const h = complianceHarness();
    await h.service.createDecision({ ...decision('ALLOW'), ...h.live });
    await h.service.blockOracleProgression({ ...control, ...h.live });
    jest.advanceTimersByTime(1_000);
    const id = await h.capture({
      type: 'compliance.resume_oracle_progression',
      routePath: '/compliance',
      payload: control,
    });
    jest.advanceTimersByTime(1_000);
    await h.service.resumeOracleProgression({ ...control, ...h.live });
    await h.service.blockOracleProgression({ ...control, ...h.live });

    await expect(h.replayer.replay(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await h.service.getTradeStatus('TRD-1')).toMatchObject({ blockState: 'blocked' });
    expect(await h.failedOperations.get(id)).toMatchObject({ failureState: 'replay_failed' });
  });

  test('an old ALLOW cannot supersede a later DENY', async () => {
    const h = complianceHarness();
    const id = await h.capture({
      type: 'compliance.create_decision',
      routePath: '/compliance',
      payload: decision('ALLOW'),
    });
    jest.advanceTimersByTime(1_000);
    await h.service.createDecision({ ...decision('DENY'), ...h.live });

    await expect(h.replayer.replay(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await h.service.getTradeStatus('TRD-1')).toMatchObject({ currentResult: 'DENY' });
  });

  test('an old ALLOW cannot supersede a DENY recorded between its first attempt and a retry', async () => {
    const h = complianceHarness();
    const allow = {
      type: 'compliance.create_decision' as const,
      routePath: '/compliance',
      payload: decision('ALLOW'),
    };
    const startedAtMs = Date.now();
    jest.advanceTimersByTime(1_000);
    await h.service.createDecision({ ...decision('DENY'), ...h.live });
    jest.advanceTimersByTime(1_000);
    await h.capture(allow, startedAtMs);
    jest.advanceTimersByTime(1_000);
    const id = await h.capture(allow);

    await expect(h.replayer.replay(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await h.service.getTradeStatus('TRD-1')).toMatchObject({ currentResult: 'DENY' });
  });

  test('replays when nothing changed since the failure', async () => {
    const h = complianceHarness();
    await h.service.createDecision({ ...decision('ALLOW'), ...h.live });
    await h.service.blockOracleProgression({ ...control, ...h.live });
    jest.advanceTimersByTime(1_000);
    const id = await h.capture({
      type: 'compliance.resume_oracle_progression',
      routePath: '/compliance',
      payload: control,
    });

    await expect(h.replayer.replay(id)).resolves.toMatchObject({ failureState: 'replayed' });
    expect(await h.service.getTradeStatus('TRD-1')).toMatchObject({ blockState: 'not_blocked' });

    // A second request that passed the route check before the first one finished.
    jest.advanceTimersByTime(1_000);
    await expect(h.replayer.replay(id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await h.failedOperations.get(id)).toMatchObject({
      failureState: 'replayed',
      metadata: { replayResult: 'succeeded' },
    });
  });
});

describe('callback replay reports the recorded delivery', () => {
  async function replayWith(status: SettlementCallbackDeliveryRecord['status']) {
    const failedOperations = createInMemoryFailedOperationStore();
    const record = await new GatewayErrorHandlerWorkflow(
      failedOperations,
    ).captureSettlementCallbackDeadLetter({
      deliveryId: 'delivery-1',
      handoffId: 'handoff-1',
      eventId: 'event-1',
      targetUrl: 'https://callback.example.test/settlement',
      requestId: 'request-1',
      requestPayload: {},
      responseStatus: 503,
      errorMessage: 'HTTP 503',
    });
    const replayer = new GatewayFailedOperationReplayer(
      failedOperations,
      {} as ComplianceService,
      {
        replayDeadLetterDelivery: jest.fn().mockResolvedValue(status),
      } as unknown as SettlementCallbackDispatcher,
    );
    const outcome = await replayer.replay(record.failedOperationId).catch((error) => error);
    return { outcome, stored: await failedOperations.get(record.failedOperationId) };
  }

  test('marks the operation replayed only when the receiver accepted it', async () => {
    const { stored } = await replayWith('delivered');
    expect(stored).toMatchObject({ failureState: 'replayed' });
  });

  test.each([
    ['dead_letter', 502],
    ['failed', 502],
    ['pending', 409],
    ['delivering', 409],
  ] as const)('keeps a %s delivery open for another replay', async (status, statusCode) => {
    const { outcome, stored } = await replayWith(status);
    expect(outcome).toMatchObject({ statusCode, details: { deliveryStatus: status } });
    expect(stored).toMatchObject({ failureState: 'open', replayEligible: true });
  });
});
