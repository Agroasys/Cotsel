/** SPDX-License-Identifier: Apache-2.0 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createInMemoryFailedOperationStore } from '../src/core/failedOperationStore';
import { registerFailedOperationRoutes } from '../src/routes/failedOperations';

test('a failed compliance operation shows what a replay repeats and nothing private', async () => {
  const failedOperations = createInMemoryFailedOperationStore();
  const capture = (operationKey: string, replaySpec: Record<string, unknown>) =>
    failedOperations.recordFailure({
      operationType: String(replaySpec.type),
      operationKey,
      targetService: 'gateway_compliance_write',
      route: '/private-route',
      method: 'POST',
      requestId: operationKey,
      replayEligible: true,
      terminalErrorClass: 'infrastructure',
      terminalErrorCode: 'UPSTREAM_UNAVAILABLE',
      terminalErrorMessage: 'private-error',
      failedAt: '2026-12-16T08:00:00.000Z',
      metadata: { replaySpec, principalSnapshot: { actorEmail: 'private-author' } },
    });
  const audit = {
    reason: 'private-reason',
    ticketRef: 'private-ticket',
    evidenceLinks: [{ kind: 'ticket', uri: 'https://private-evidence.example.test' }],
  };
  await capture('decision', {
    type: 'compliance.create_decision',
    routePath: '/private-route',
    payload: {
      tradeId: 'TRD-1',
      decisionType: 'KYT',
      result: 'ALLOW',
      reasonCode: 'CMP_OVERRIDE_ACTIVE',
      overrideWindowEndsAt: '2026-12-17T08:00:00.000Z',
      provider: 'private-provider',
      providerRef: 'private-reference',
      subjectId: 'private-subject',
      audit,
    },
  });
  await capture('resume', {
    type: 'compliance.resume_oracle_progression',
    routePath: '/private-route',
    payload: { tradeId: 'TRD-1', reasonCode: 'CMP_KYT_CLEAR', decisionId: 'decision-1', audit },
  });
  const router = express.Router();
  registerFailedOperationRoutes(
    router,
    { config: {}, failedOperationStore: failedOperations } as never,
    (_req, _res, next) => next(),
  );
  const server = express().use(router).listen(0);
  await once(server, 'listening');
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/operations/failed-operations`,
    );
    const body = await response.text();
    const intents = Object.fromEntries(
      JSON.parse(body).data.items.map((item: { requestId: string; complianceIntent: unknown }) => [
        item.requestId,
        item.complianceIntent,
      ]),
    );
    expect(intents).toEqual({
      decision: {
        decisionType: 'KYT',
        result: 'ALLOW',
        reasonCode: 'CMP_OVERRIDE_ACTIVE',
        overrideWindowEndsAt: '2026-12-17T08:00:00.000Z',
        decisionId: null,
      },
      resume: {
        decisionType: null,
        result: null,
        reasonCode: 'CMP_KYT_CLEAR',
        overrideWindowEndsAt: null,
        decisionId: 'decision-1',
      },
    });
    expect(body).not.toContain('private');
  } finally {
    server.close();
  }
});
