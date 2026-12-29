/** SPDX-License-Identifier: Apache-2.0 */
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { baseTestGatewayConfig } from './support/testConfig';
import { ComplianceService } from '../src/core/complianceService';
import { createPostgresComplianceStore } from '../src/core/complianceStore';
import { createPostgresComplianceWriteStore } from '../src/core/complianceWriteStore';
import {
  GatewayErrorHandlerWorkflow,
  GatewayFailedOperationReplayer,
} from '../src/core/errorHandlerWorkflow';
import { createPostgresFailedOperationStore } from '../src/core/failedOperationStore';
import { SettlementCallbackDispatcher } from '../src/core/settlementCallbackDispatcher';
import { SettlementService } from '../src/core/settlementService';
import { createPostgresSettlementStore } from '../src/core/settlementStore';

const describePostgres =
  process.env.GATEWAY_TEST_USE_LOCAL_POSTGRES === 'true' ||
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL)
    ? describe
    : describe.skip;

describePostgres('failed-operation replay against stored state', () => {
  jest.setTimeout(60_000);

  test('a callback stays replayable until its receiver accepts it, and pages are bounded', async () => {
    const db = await createUserActionEnginePostgres();
    try {
      const config = {
        ...baseTestGatewayConfig,
        settlementCallbackEnabled: true,
        settlementCallbackUrl: 'http://127.0.0.1:1/unused-callback',
        settlementCallbackApiKey: 'fixture-key',
        settlementCallbackApiSecret: 'fixture-secret',
        settlementCallbackMaxAttempts: 1,
      };
      const store = createPostgresSettlementStore(db.runtime);
      const failedOperations = createPostgresFailedOperationStore(db.runtime);
      const service = new SettlementService(config, store);
      for (const name of ['first', 'second']) {
        const { handoffId } = await service.createHandoff({
          platformId: 'replay-test',
          platformHandoffId: name,
          tradeId: '1',
          phase: 'lock',
          settlementChannel: 'cotsel_escrow',
          displayCurrency: 'USD',
          displayAmount: '1.00',
          requestId: 'replay-test',
          sourceApiKeyId: 'fixture-key',
        });
        await service.recordExecutionEvent({
          handoffId,
          eventType: 'submitted',
          executionStatus: 'submitted',
          reconciliationStatus: 'pending',
          observedAt: new Date().toISOString(),
          requestId: 'replay-test',
          sourceApiKeyId: 'fixture-key',
        });
      }
      let receiverStatus = 503;
      const dispatcher = new SettlementCallbackDispatcher(config, store, {
        fetchImpl: (async () => new Response(null, { status: receiverStatus })) as typeof fetch,
        failedOperationWorkflow: new GatewayErrorHandlerWorkflow(failedOperations),
      });
      await dispatcher.processDueDeliveries();

      const firstPage = await failedOperations.list({ page: { limit: 1, offset: 0 } });
      const secondPage = await failedOperations.list({ page: { limit: 1, offset: 1 } });
      expect([firstPage.length, secondPage.length]).toEqual([1, 1]);
      const id = firstPage[0].failedOperationId;
      const { handoffId } = firstPage[0].metadata.replaySpec as { handoffId: string };
      const ownFailures = await failedOperations.list({ handoffId });
      expect(ownFailures.map((record) => record.failedOperationId)).toEqual([id]);
      expect(secondPage[0].failedOperationId).not.toBe(id);

      const replayer = new GatewayFailedOperationReplayer(
        failedOperations,
        {} as ComplianceService,
        dispatcher,
      );
      await expect(replayer.replay(id)).rejects.toMatchObject({
        statusCode: 502,
        details: { deliveryStatus: 'dead_letter' },
      });
      expect(await failedOperations.get(id)).toMatchObject({ failureState: 'open', retryCount: 2 });

      receiverStatus = 202;
      await expect(replayer.replay(id)).resolves.toMatchObject({ failureState: 'replayed' });
      expect(await failedOperations.list({ failureState: 'open' })).toHaveLength(1);
    } finally {
      await db.close();
    }
  });

  test('stored times decide whether a compliance replay is superseded', async () => {
    const db = await createUserActionEnginePostgres();
    try {
      const store = createPostgresComplianceStore(db.runtime);
      const compliance = new ComplianceService(
        store,
        createPostgresComplianceWriteStore(db.runtime, store),
      );
      const failedOperations = createPostgresFailedOperationStore(db.runtime);
      const principal = {
        sessionReference: 'session',
        session: {
          accountId: 'account',
          userId: 'uid',
          walletAddress: '0x00000000000000000000000000000000000000aa',
          role: 'admin' as const,
          capabilities: [],
          signerAuthorizations: [],
          issuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        gatewayRoles: [],
        operatorActionCapabilities: [],
        treasuryCapabilities: [],
        writeEnabled: true,
      };
      const payload = {
        tradeId: 'TRD-1',
        decisionType: 'KYT' as const,
        result: 'DENY' as const,
        reasonCode: 'CMP_PROVIDER_UNAVAILABLE' as const,
        provider: 'provider',
        providerRef: 'reference',
        subjectId: 'subject',
        subjectType: 'counterparty',
        riskLevel: 'high' as const,
        overrideWindowEndsAt: null,
        correlationId: 'correlation',
        attestation: null,
        audit: { reason: 'Recorded decision.', evidenceLinks: [], ticketRef: 'INC-1' },
      };
      const requestContext = { requestId: 'request', correlationId: 'correlation', startedAtMs: 0 };
      const failedAt = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
      const record = (operationKey: string, at: string) =>
        failedOperations.recordFailure({
          operationType: 'compliance.create_decision',
          operationKey,
          targetService: 'gateway_compliance_write',
          route: '/compliance/decisions',
          method: 'POST',
          requestId: operationKey,
          idempotencyKey: operationKey,
          replayEligible: true,
          terminalErrorClass: 'infrastructure',
          terminalErrorCode: 'UPSTREAM_UNAVAILABLE',
          terminalErrorMessage: 'unavailable',
          failedAt: at,
          metadata: {
            startedAt: at,
            replaySpec: { type: 'compliance.create_decision', routePath: '/compliance', payload },
          },
        });
      const before = await record('before', failedAt(-1_000));
      await compliance.createDecision({
        ...payload,
        principal,
        requestContext,
        routePath: '/compliance',
        idempotencyKey: 'live',
      });
      const after = await record('after', failedAt(1_000));
      const replayer = new GatewayFailedOperationReplayer(
        failedOperations,
        compliance,
        {} as SettlementCallbackDispatcher,
      );
      await expect(replayer.replay(before.failedOperationId)).rejects.toMatchObject({
        statusCode: 409,
      });
      await expect(replayer.replay(after.failedOperationId)).resolves.toMatchObject({
        failureState: 'replayed',
      });
      // A second replay that lost the race reports its conflict last.
      await failedOperations.markReplayFailed(after.failedOperationId, failedAt(2_000), {
        terminalErrorClass: 'upstream_business',
        terminalErrorCode: 'CONFLICT',
        terminalErrorMessage: 'changed',
      });
      expect(await failedOperations.get(after.failedOperationId)).toMatchObject({
        failureState: 'replayed',
        metadata: { replayResult: 'succeeded' },
      });
    } finally {
      await db.close();
    }
  });

  describe('while another compliance write is in progress', () => {
    const audit = { reason: 'Recorded decision.', evidenceLinks: [], ticketRef: 'INC-1' };
    const decision = (result: 'ALLOW' | 'DENY') => ({
      tradeId: 'TRD-1',
      decisionType: 'KYT' as const,
      result,
      reasonCode: result === 'ALLOW' ? 'CMP_KYT_CLEAR' : 'CMP_PROVIDER_UNAVAILABLE',
      provider: 'provider',
      providerRef: 'reference',
      subjectId: 'subject',
      subjectType: 'counterparty',
      riskLevel: 'high' as const,
      overrideWindowEndsAt: null,
      correlationId: 'correlation',
      attestation: null,
      audit,
    });
    const control = { tradeId: 'TRD-1', reasonCode: 'CMP_KYT_CLEAR', decisionId: null, audit };
    const live = (idempotencyKey: string) => ({
      principal: {
        sessionReference: 'session',
        session: {
          accountId: 'account',
          userId: 'uid',
          walletAddress: '0x00000000000000000000000000000000000000aa',
          role: 'admin' as const,
          capabilities: [],
          signerAuthorizations: [],
          issuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
        gatewayRoles: [],
        operatorActionCapabilities: [],
        treasuryCapabilities: [],
        writeEnabled: true,
      },
      requestContext: { requestId: 'request', correlationId: 'correlation', startedAtMs: 0 },
      routePath: '/compliance',
      idempotencyKey,
    });

    async function withTrade(
      run: (h: {
        compliance: ComplianceService;
        failedOperations: ReturnType<typeof createPostgresFailedOperationStore>;
        store: ReturnType<typeof createPostgresComplianceStore>;
        writeStore: ReturnType<typeof createPostgresComplianceWriteStore>;
        replay: (type: string, payload: object) => Promise<() => Promise<unknown>>;
        /** Holds the lock of the trade until each write waits for it, in the given order. */
        inOrder: (
          ...writes: Array<() => Promise<unknown>>
        ) => Promise<PromiseSettledResult<unknown>[]>;
      }) => Promise<void>,
    ) {
      const db = await createUserActionEnginePostgres();
      try {
        const store = createPostgresComplianceStore(db.runtime);
        const writeStore = createPostgresComplianceWriteStore(db.runtime, store);
        const compliance = new ComplianceService(store, writeStore);
        const failedOperations = createPostgresFailedOperationStore(db.runtime);
        const replayer = new GatewayFailedOperationReplayer(
          failedOperations,
          compliance,
          {} as SettlementCallbackDispatcher,
        );
        await run({
          compliance,
          failedOperations,
          store,
          writeStore,
          async replay(type, payload) {
            const { failedOperationId } = await new GatewayErrorHandlerWorkflow(failedOperations)
              .captureFailure({
                operationType: type as 'compliance.create_decision',
                operationKey: type,
                targetService: 'gateway_compliance_write',
                route: '/compliance',
                method: 'POST',
                requestContext: { ...live('').requestContext, startedAtMs: Date.now() },
                idempotencyKey: type,
                principal: live('').principal,
                replaySpec: { type, routePath: '/compliance', payload } as never,
                error: new Error('database unavailable'),
              })
              .then((record) => record!);
            return () => replayer.replay(failedOperationId);
          },
          async inOrder(...writes) {
            const holder = await db.runtime.connect();
            const started: Promise<unknown>[] = [];
            try {
              await holder.query('BEGIN');
              await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
                'compliance:TRD-1',
              ]);
              for (const write of writes) {
                started.push(write());
                started[started.length - 1].catch(() => undefined);
                for (let waiting = 0, tries = 0; waiting < started.length; tries += 1) {
                  if (tries > 500)
                    throw new Error('A write did not wait for the lock of the trade');
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  const { rows } = await holder.query<{ waiting: number }>(
                    `SELECT COUNT(*)::int AS waiting FROM pg_locks
                     WHERE locktype = 'advisory' AND NOT granted
                       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
                  );
                  waiting = rows[0].waiting;
                }
              }
            } finally {
              await holder.query('ROLLBACK');
              holder.release();
            }
            return Promise.allSettled(started);
          },
        });
      } finally {
        await db.close();
      }
    }

    test('a replayed ALLOW is refused when a DENY is recorded first', async () => {
      await withTrade(async ({ compliance, replay, inOrder }) => {
        const replayAllow = await replay('compliance.create_decision', decision('ALLOW'));
        const [deny, allow] = await inOrder(
          () => compliance.createDecision({ ...decision('DENY'), ...live('deny') }),
          replayAllow,
        );
        expect(deny.status).toBe('fulfilled');
        expect(allow).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
        expect(await compliance.getTradeStatus('TRD-1')).toMatchObject({ currentResult: 'DENY' });
      });
    });

    test('a record without a start time keeps its first failure when the operation is tried again', async () => {
      await withTrade(async ({ compliance, replay, failedOperations }) => {
        await failedOperations.recordFailure({
          operationType: 'compliance.create_decision',
          operationKey: 'compliance.create_decision',
          targetService: 'gateway_compliance_write',
          route: '/compliance',
          method: 'POST',
          requestId: 'request',
          replayEligible: true,
          terminalErrorClass: 'infrastructure',
          terminalErrorCode: 'UPSTREAM_UNAVAILABLE',
          terminalErrorMessage: 'unavailable',
          failedAt: new Date(Date.now() - 1_000).toISOString(),
        });
        await compliance.createDecision({ ...decision('DENY'), ...live('deny') });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const replayAllow = await replay('compliance.create_decision', decision('ALLOW'));
        await expect(replayAllow()).rejects.toMatchObject({ statusCode: 409 });
      });
    });

    test('a DENY that is recorded after a replayed ALLOW is the latest decision', async () => {
      await withTrade(async ({ compliance, replay, inOrder }) => {
        const replayAllow = await replay('compliance.create_decision', decision('ALLOW'));
        const results = await inOrder(replayAllow, () =>
          compliance.createDecision({ ...decision('DENY'), ...live('deny') }),
        );
        expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
        expect(await compliance.getTradeStatus('TRD-1')).toMatchObject({ currentResult: 'DENY' });
      });
    });

    test('the order of the writes decides, not the time at which a request began', async () => {
      await withTrade(async ({ compliance, store, writeStore }) => {
        const allow = await compliance.createDecision({ ...decision('ALLOW'), ...live('allow') });
        const deny = {
          ...allow,
          decisionId: 'late-deny',
          result: 'DENY' as const,
          idempotencyKey: 'deny',
          decidedAt: new Date(Date.parse(allow.decidedAt) - 60_000).toISOString(),
        };
        await writeStore.saveDecisionWithAudit(deny, {
          eventType: 'compliance.decision.recorded',
          route: '/compliance',
          method: 'POST',
          requestId: 'request',
          status: 'recorded',
        });
        expect(await store.getLatestDecision('TRD-1')).toMatchObject({ decisionId: 'late-deny' });
      });
    });

    test('a replayed release of a hold is refused when a DENY is recorded first', async () => {
      await withTrade(async ({ compliance, replay, inOrder }) => {
        await compliance.createDecision({ ...decision('ALLOW'), ...live('allow') });
        await compliance.blockOracleProgression({ ...control, ...live('block') });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const replayResume = await replay('compliance.resume_oracle_progression', control);
        const [, resume] = await inOrder(
          () => compliance.createDecision({ ...decision('DENY'), ...live('deny') }),
          replayResume,
        );
        expect(resume).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
        expect(await compliance.getTradeStatus('TRD-1')).toMatchObject({
          currentResult: 'DENY',
          blockState: 'blocked',
        });
      });
    });
  });
});
