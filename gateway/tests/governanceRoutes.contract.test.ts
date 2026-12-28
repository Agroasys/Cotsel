/** SPDX-License-Identifier: Apache-2.0 */
import { loadOpenApiSpec } from '../src/openapi/spec';
import { createSchemaValidator, hasOperation } from '../src/openapi/contract';
import type { SignerAuthorization } from '../src/core/authSessionClient';
import { freshStepUp } from './support/stepUp';
import { workflowRecord } from '../src/routes/approvalHistory';
import type { GovernanceProposalState } from '../src/core/governanceStatusService';
import { startServer } from './support/governanceHistoryServer';
const corporateSigner: SignerAuthorization = {
  bindingId: 'binding-admin-1',
  walletAddress: '0x00000000000000000000000000000000000000AA',
  actionClass: 'governance',
  environment: 'staging',
  approvedAt: '2026-09-11T08:00:00.000Z',
  approvedBy: 'security-owner',
  ticketRef: 'WP1-641',
  notes: null,
};

describe('gateway governance read routes contract', () => {
  const spec = loadOpenApiSpec();
  const validateStatus = createSchemaValidator(
    spec,
    '#/components/schemas/GovernanceStatusResponse',
  );
  const validatePrepared = createSchemaValidator(
    spec,
    '#/components/schemas/GovernanceActionPreparedResponse',
  );

  test('reads scoped approval history without granting a vote or exposing session data', async () => {
    const { server, baseUrl, governanceActionStore, governanceStatusService } =
      await startServer('admin');
    try {
      const at = '2026-12-01T00:00:00.000Z';
      await governanceActionStore.save({
        actionId: 'action-1',
        intentKey: 'oracle-1',
        proposalId: 1,
        category: 'oracle_update',
        status: 'prepared',
        flowType: 'direct_sign',
        contractMethod: 'approveOracleUpdate',
        txHash: null,
        blockNumber: null,
        tradeId: null,
        chainId: '31337',
        targetAddress: null,
        broadcastAt: null,
        createdAt: at,
        expiresAt: at,
        executedAt: null,
        requestId: 'request-1',
        correlationId: 'correlation-1',
        errorCode: null,
        errorMessage: null,
        audit: {
          reason: 'Test history',
          ticketRef: 'OPS-1',
          evidenceLinks: [],
          actorSessionId: 'private-session',
          actorWallet: null,
          actorRole: 'admin',
          createdAt: at,
          requestedBy: 'uid-admin',
        },
      });
      const get = (suffix: string) =>
        fetch(baseUrl + '/approvals' + suffix, { headers: { Authorization: 'Bearer sess-admin' } });
      for (const [path, schema] of [
        ['?category=oracle_update&limit=200', 'List'],
        ['/action-1', 'Detail'],
      ]) {
        const response = await get(path);
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(
          createSchemaValidator(
            spec,
            '#/components/schemas/ApprovalWorkflow' + schema + 'Response',
          )(data),
        ).toBe(true);
        expect(JSON.stringify(data)).not.toContain('private-session');
        expect((data.data.items?.[0] ?? data.data).review.approvalCount).toBeNull();
      }
      const action = await governanceActionStore.get('action-1');
      if (!action) throw new Error('Missing fixture action');
      for (const [contractMethod, reviewType] of Object.entries({
        cancelExpiredOracleUpdateProposal: 'cancel',
        cancelUnpauseProposal: 'cancel',
        cancelExpiredTreasuryPayoutAddressUpdateProposal: 'cancel',
        approveOracleUpdate: 'approve',
        executeOracleUpdate: 'execute',
        executeTreasuryPayoutAddressUpdate: 'execute',
        proposeOracleUpdate: 'other',
      })) {
        const history = workflowRecord(
          {
            ...action,
            status: 'executed',
            verificationState: 'verified',
            executedAt: at,
            txHash: '0x' + '1'.repeat(64),
            contractMethod,
          },
          2,
          true,
        );
        expect(history.review.items?.[0]?.reviewType).toBe(reviewType);
      }
      const signed = workflowRecord(
        {
          ...action,
          status: 'executed',
          verificationState: 'verified',
          executedAt: at,
          txHash: '0x' + '1'.repeat(64),
          finalSignerWallet: '0x' + '5'.repeat(40),
          audit: { ...action.audit, actorWallet: '0x' + '6'.repeat(40) },
        },
        2,
        true,
      );
      expect(signed.review.items?.[0]?.actorWallet).toBe('0x' + '5'.repeat(40));
      expect(signed.request.actorWallet).toBe('0x' + '6'.repeat(40));

      jest
        .mocked(governanceStatusService.getApprovalThreshold)
        .mockRejectedValueOnce(new Error('chain is slow'));
      const degraded = (await (await get('')).json()).data;
      expect(degraded).toMatchObject({ available: false, sourceFreshAt: null });
      expect(degraded.items[0].review.approvalsRequired).toBeNull();
      expect(governanceStatusService.getGovernanceStatus).not.toHaveBeenCalled();
      for (const [createdAt, status] of [
        ['1', 400],
        ['2026-02-30T00:00:00.000Z', 400],
        [at, 200],
      ] as const) {
        const cursor = Buffer.from(JSON.stringify({ createdAt, actionId: 'action-1' }));
        expect((await get('?cursor=' + cursor.toString('base64url'))).status).toBe(status);
      }
      expect((await get('/missing')).status).toBe(404);
      expect((await get('?cursor=invalid')).status).toBe(400);
      expect((await get('?limit=201')).status).toBe(400);
      expect((await get('?category=pause')).status).toBe(400);
    } finally {
      server.close();
    }
    const buyer = await startServer('buyer');
    try {
      expect(
        (await fetch(buyer.baseUrl + '/approvals', { headers: { Authorization: 'Bearer buyer' } }))
          .status,
      ).toBe(403);
    } finally {
      buyer.server.close();
    }
  });
  test('OpenAPI spec exposes the governance status endpoint', () => {
    expect(hasOperation(spec, 'get', '/governance/status')).toBe(true);
    expect(hasOperation(spec, 'post', '/governance/pause/prepare')).toBe(true);
    expect(hasOperation(spec, 'post', '/governance/actions/{actionId}/confirm')).toBe(true);
    expect(hasOperation(spec, 'post', '/governance/pause')).toBe(false);
  });

  test('GET /governance/status returns a schema-valid governance snapshot read from chain', async () => {
    const { server, baseUrl } = await startServer('admin');

    try {
      const response = await fetch(`${baseUrl}/governance/status`, {
        headers: {
          Authorization: 'Bearer sess-admin',
          'x-request-id': 'req-governance-status',
        },
      });
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.get('x-request-id')).toBe('req-governance-status');
      expect(validateStatus(payload)).toBe(true);
      expect(payload.data.activeOracleProposalIds).toEqual([7]);
    } finally {
      server.close();
    }
  });

  test('governance read routes require an authenticated admin session', async () => {
    const unauthenticated = await startServer(null);
    const nonAdmin = await startServer('buyer');

    try {
      const unauthenticatedResponse = await fetch(`${unauthenticated.baseUrl}/governance/status`);
      const unauthenticatedPayload = await unauthenticatedResponse.json();

      expect(unauthenticatedResponse.status).toBe(401);
      expect(unauthenticatedPayload.error.code).toBe('AUTH_REQUIRED');

      const forbiddenResponse = await fetch(`${nonAdmin.baseUrl}/governance/status`, {
        headers: { Authorization: 'Bearer sess-buyer' },
      });
      const forbiddenPayload = await forbiddenResponse.json();

      expect(forbiddenResponse.status).toBe(403);
      expect(forbiddenPayload.error.code).toBe('FORBIDDEN');
    } finally {
      unauthenticated.server.close();
      nonAdmin.server.close();
    }
  });

  test('an admin session receives no governance signer authority without an exact register entry', async () => {
    const { server, baseUrl } = await startServer('admin');
    try {
      const response = await fetch(`${baseUrl}/governance/pause/prepare`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sess-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'governance-unregistered-wallet',
        },
        body: JSON.stringify({
          signerWallet: '0x00000000000000000000000000000000000000aa',
          audit: {
            reason: 'Attempt with no explicit signer register entry.',
            ticketRef: 'WP1-641',
            evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/WP1-641' }],
          },
        }),
      });
      const payload = await response.json();
      expect(response.status).toBe(403);
      expect(payload.error.code).toBe('SIGNER_NOT_AUTHORIZED');
    } finally {
      server.close();
    }
  });

  test.each([
    ['a stale step-up', freshStepUp(301), 'stale'],
    [
      'a session without authentication assurance',
      { authTime: null, method: null, strength: null },
      'no_assurance',
    ],
  ])(
    'governance mutations refuse %s with step_up_required',
    async (_label, authentication, refusal) => {
      const { server, baseUrl } = await startServer('admin', [], undefined, authentication);
      try {
        const response = await fetch(`${baseUrl}/governance/pause/prepare`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer sess-admin',
            'Content-Type': 'application/json',
            'Idempotency-Key': `governance-step-up-${refusal}`,
          },
          body: JSON.stringify({
            signerWallet: '0x00000000000000000000000000000000000000aa',
            audit: {
              reason: 'Attempt without a fresh step-up.',
              ticketRef: 'COTSEL-946',
              evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/COTSEL-946' }],
            },
          }),
        });
        const payload = await response.json();
        expect(response.status).toBe(403);
        expect(payload.error.code).toBe('FORBIDDEN');
        expect(payload.error.details).toMatchObject({ reason: 'step_up_required', refusal });
      } finally {
        server.close();
      }
    },
  );

  test('a wildcard signer environment is rejected instead of authorizing every deployment', async () => {
    const { server, baseUrl } = await startServer('admin', [
      {
        bindingId: 'legacy-wildcard',
        walletAddress: '0x00000000000000000000000000000000000000aa',
        actionClass: 'governance',
        environment: '*',
        approvedAt: '2026-09-11T08:00:00.000Z',
        approvedBy: 'legacy-admin-role',
        ticketRef: null,
        notes: null,
      },
    ]);
    try {
      const response = await fetch(`${baseUrl}/governance/pause/prepare`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sess-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'governance-wildcard-wallet',
        },
        body: JSON.stringify({
          signerWallet: '0x00000000000000000000000000000000000000aa',
          audit: {
            reason: 'Attempt with a retired wildcard signer grant.',
            ticketRef: 'WP1-641',
            evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/WP1-641' }],
          },
        }),
      });
      const payload = await response.json();
      expect(response.status).toBe(403);
      expect(payload.error.code).toBe('SIGNER_NOT_AUTHORIZED');
    } finally {
      server.close();
    }
  });

  test('a corporate signer prepares an exact action without a participant wallet', async () => {
    const { server, baseUrl } = await startServer('admin', [corporateSigner]);
    try {
      const response = await fetch(`${baseUrl}/governance/pause/prepare`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sess-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'governance-exact-wallet',
        },
        body: JSON.stringify({
          signerWallet: '0x00000000000000000000000000000000000000AA',
          audit: {
            reason: 'Prepare with exact registered hardware-wallet authority.',
            ticketRef: 'WP1-641',
            evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/WP1-641' }],
          },
        }),
      });
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(validatePrepared(payload)).toBe(true);
      expect(payload.data.signing).toMatchObject({
        actionId: payload.data.actionId,
        intentKey: payload.data.intentKey,
        actionType: 'pause',
        auditReference: 'WP1-641',
        chainId: 31337,
        signerWallet: '0x00000000000000000000000000000000000000AA',
        txRequest: {
          chainId: 31337,
          from: '0x00000000000000000000000000000000000000AA',
          value: '0',
          nonce: 0,
        },
      });
    } finally {
      server.close();
    }
  });

  test('refuses to prepare a vote or execution on a superseded proposal', async () => {
    const { server, baseUrl, governanceStatusService } = await startServer('admin', [
      corporateSigner,
    ]);
    const proposal = {
      proposalId: 7,
      approvalCount: 2,
      executed: false,
      cancelled: false,
      expired: false,
      superseded: true,
    };
    jest
      .mocked(governanceStatusService.getOracleProposalState)
      .mockResolvedValue(proposal as unknown as GovernanceProposalState);
    jest
      .mocked(governanceStatusService.getTreasuryPayoutReceiverProposalState)
      .mockResolvedValue(proposal as unknown as GovernanceProposalState);
    try {
      for (const path of ['oracle', 'treasury/payout-receiver'])
        for (const action of ['approve', 'execute']) {
          const response = await fetch(
            `${baseUrl}/governance/${path}/proposals/7/${action}/prepare`,
            {
              method: 'POST',
              headers: {
                Authorization: 'Bearer sess-admin',
                'Content-Type': 'application/json',
                'Idempotency-Key': `superseded-${path}-${action}`,
              },
              body: JSON.stringify({
                signerWallet: corporateSigner.walletAddress,
                audit: {
                  reason: 'Act on a proposal from an earlier governance epoch.',
                  ticketRef: 'WP1-641',
                  evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/WP1-641' }],
                },
              }),
            },
          );
          expect(response.status).toBe(409);
          expect((await response.json()).error.message).toMatch(
            /no longer approvable|not executable/,
          );
        }
    } finally {
      server.close();
    }
  });

  test('rejects unbounded treasury sweep preparation even for an authorized registrar', async () => {
    const signerWallet = corporateSigner.walletAddress;
    const { server, baseUrl } = await startServer('admin', [corporateSigner]);

    try {
      const response = await fetch(`${baseUrl}/governance/treasury/sweep/prepare`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sess-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'legacy-unbounded-treasury-sweep',
        },
        body: JSON.stringify({
          signerWallet,
          audit: {
            reason: 'Attempt unbounded full balance Treasury sweep.',
            ticketRef: 'TREASURY-439',
            evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/TREASURY-439' }],
          },
        }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: 'CONFLICT', details: { reason: 'TREASURY_SWEEP_INTENT_UNSUPPORTED' } },
      });
    } finally {
      server.close();
    }
  });

  test('blocks wallet handoff when Auth revokes the signer during preparation', async () => {
    const { server, baseUrl } = await startServer(
      'admin',
      [
        {
          bindingId: 'binding-admin-1',
          walletAddress: '0x00000000000000000000000000000000000000AA',
          actionClass: 'governance',
          environment: 'staging',
          approvedAt: '2026-09-11T08:00:00.000Z',
          approvedBy: 'security-owner',
          ticketRef: 'WP1-641',
          notes: null,
        },
      ],
      [],
    );
    try {
      const response = await fetch(`${baseUrl}/governance/pause/prepare`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sess-admin',
          'Content-Type': 'application/json',
          'Idempotency-Key': 'governance-revoked-before-handoff',
        },
        body: JSON.stringify({
          signerWallet: '0x00000000000000000000000000000000000000AA',
          audit: {
            reason: 'Prove revoked signer authority cannot reach wallet handoff.',
            ticketRef: 'WP1-641',
            evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/WP1-641' }],
          },
        }),
      });
      expect(response.status).toBe(403);
      expect((await response.json()).error.code).toBe('SIGNER_NOT_AUTHORIZED');
    } finally {
      server.close();
    }
  });
});
