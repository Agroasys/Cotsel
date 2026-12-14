/** SPDX-License-Identifier: Apache-2.0 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgroasysEscrow__factory, EscrowRecoveryRegistry__factory } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { Pool } from 'pg';
import { createApp } from '../src/app';
import { createGovernanceActivityMonitor } from '../src/core/governanceActivityMonitor';
import { createInMemoryGovernanceActionStore } from '../src/core/governanceInMemoryStore';
import type { GovernanceMutationService } from '../src/core/governanceMutationService';
import {
  classifyReviewedRegistryProtection,
  createRegistryProtectionService,
  parseRegistryProtectionAction,
  type RegistryProtectionReviewActor,
} from '../src/core/governanceRegistryProtection';
import type { GovernanceTransactionVerifier } from '../src/core/governanceMutationTypes';
import type { GovernanceMutationPreflightReader } from '../src/core/governanceStatusService';
import { createInMemoryIdempotencyStore } from '../src/core/idempotencyStore';
import { createGovernanceRouter } from '../src/routes/governance';
import { dockerAvailable, withGovernancePostgres } from './helpers/governancePostgresHarness';
import { sendInProcessRequest } from './support/inProcessHttp';
import { baseTestGatewayConfig } from './support/testConfig';
import { createTreasurySessionClient } from './support/treasurySessions';

jest.mock('@agroasys/sdk/rpc/failoverProvider', () => ({ createManagedRpcProvider: jest.fn() }));

const hash = (digit: string) => `0x${digit.repeat(64)}`;
const escrow = '0x0000000000000000000000000000000000000011';
const registry = '0x0000000000000000000000000000000000000022';
const signer = actor('signer', '3');
const reviewer = actor('reviewer', '4');
const escrowAbi = AgroasysEscrow__factory.createInterface();
const registryAbi = EscrowRecoveryRegistry__factory.createInterface();
const config = {
  ...baseTestGatewayConfig,
  escrowAddress: escrow,
  governanceRecoveryRegistry: registry,
};
const audit = {
  reason: 'Review the open incident',
  ticketRef: 'INC-103',
  evidenceLinks: [{ kind: 'ticket' as const, uri: 'https://example.test/INC-103' }],
};

function actor(userId: string, digit: string): RegistryProtectionReviewActor {
  return {
    actorId: `account:${userId}`,
    userId,
    walletAddress: `0x${digit.repeat(40)}`,
    bindingId: `binding-${userId}`,
    requestId: `request-${userId}`,
    correlationId: `correlation-${userId}`,
    route: '/governance/registry-protection',
  };
}

test('accepts only canonical protective terms', () => {
  expect(
    parseRegistryProtectionAction({
      method: 'containReconciliation',
      tradeId: '0',
      incidentRef: hash('A'),
    }),
  ).toEqual({ method: 'containReconciliation', tradeId: '0', incidentRef: hash('a') });
  expect(() =>
    parseRegistryProtectionAction({
      method: 'refreshProtection',
      scope: 'GLOBAL',
      tradeId: '1',
    }),
  ).toThrow('Invalid recovery registry protection action');
  expect(() =>
    parseRegistryProtectionAction({
      method: 'proposeReconciliationUnpause',
      tradeId: '1',
      incidentRef: hash('a'),
    }),
  ).toThrow('Invalid recovery registry protection action');
});

test('the Gateway routes require a registered signer and bind review to the supplied hash', async () => {
  const reviewHash = 'a'.repeat(64);
  const actionId = '00000000-0000-4000-8000-000000000001';
  const transaction = { chainId: config.chainId, to: registry, from: signer.walletAddress };
  const prepare = jest.fn();
  const get = jest.fn().mockResolvedValue({ txRequest: transaction, reviewHash, audit });
  const review = jest.fn().mockResolvedValue({
    preparation: { txRequest: transaction },
    reviewedAt: '2026-12-13T10:00:00.000Z',
  });
  const routeConfig = { ...config, enableMutations: true, writeAllowlist: ['uid-admin'] };
  const app = createApp(routeConfig, {
    version: '0.1.0',
    commitSha: 'test',
    buildTime: '2026-12-13T00:00:00.000Z',
    readinessCheck: async () => [],
    extraRouter: createGovernanceRouter({
      authSessionClient: createTreasurySessionClient('admin', {
        capabilities: ['governance:write'],
        signerAuthorizations: [
          {
            bindingId: reviewer.bindingId,
            walletAddress: reviewer.walletAddress,
            actionClass: 'governance',
            environment: 'test',
            approvedAt: '2026-03-14T00:00:00.000Z',
            approvedBy: 'policy-owner',
            ticketRef: 'INC-103',
            notes: null,
          },
        ],
      }),
      config: routeConfig,
      governanceStatusService: {} as GovernanceMutationPreflightReader,
      governanceActionStore: createInMemoryGovernanceActionStore(),
      governanceMutationService: {} as GovernanceMutationService,
      idempotencyStore: createInMemoryIdempotencyStore(),
      registryProtection: { prepare, review, get },
    }),
  });
  const post = (route: string, key: string, body: object) =>
    sendInProcessRequest(app, {
      method: 'POST',
      path: `/api/dashboard-gateway/v1/governance/registry-protection/${route}`,
      headers: {
        authorization: 'Bearer sess-admin',
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify({ ...body, audit }),
    });
  const denied = await post('prepare', 'missing-registry-signer', {
    signerWallet: signer.walletAddress,
    method: 'refreshProtection',
    scope: 'TRADE',
    tradeId: '7',
  });
  expect(denied.status).toBe(403);
  expect(prepare).not.toHaveBeenCalled();
  const malformed = await post(`${actionId}/review`, 'missing-review-hash', {
    signerWallet: reviewer.walletAddress,
  });
  expect(malformed.status).toBe(400);
  expect(review).not.toHaveBeenCalled();
  const stored = await sendInProcessRequest(app, {
    method: 'GET',
    path: `/api/dashboard-gateway/v1/governance/registry-protection/${actionId}`,
    headers: { authorization: 'Bearer sess-admin' },
  });
  expect(stored.status).toBe(200);
  expect(get).toHaveBeenCalledWith(actionId);
  const accepted = await post(`${actionId}/review`, 'exact-review-hash', {
    signerWallet: reviewer.walletAddress,
    reviewHash,
  });
  expect(accepted.status).toBe(200);
  expect(review).toHaveBeenCalledWith(
    actionId,
    reviewHash,
    expect.objectContaining({
      walletAddress: reviewer.walletAddress,
      bindingId: reviewer.bindingId,
    }),
    expect.objectContaining({ ticketRef: audit.ticketRef }),
  );
});

(dockerAvailable ? test : test.skip).each([
  ['refreshProtection', false],
  ['refreshProtection', true],
  ['containReconciliation', false],
  ['containReconciliation', true],
] as const)(
  'checks finalized %s with independent review %s',
  async (method, approved) => {
    await withGovernancePostgres(async (port) => {
      const pool = new Pool({
        host: '127.0.0.1',
        port,
        user: 'postgres',
        password: 'postgres',
        database: 'gateway_test',
      });
      const runtime = new Pool({
        host: '127.0.0.1',
        port,
        user: 'gateway_runtime',
        password: 'gateway-runtime-test',
        database: 'gateway_test',
        options: '-c app.service_name=gateway',
      });
      try {
        const admin = await pool.connect();
        try {
          await admin.query("SET app.runtime_db_user = 'gateway_runtime'");
          for (const file of [
            '023_governance_activity_cursor.sql',
            '024_governance_alert_outbox.sql',
          ]) {
            await admin.query(
              readFileSync(join(__dirname, '../src/database/schema', file), 'utf8'),
            );
          }
        } finally {
          admin.release();
        }
        const verifier: GovernanceTransactionVerifier = {
          resolveRecoveryRegistryAddress: jest.fn().mockResolvedValue(registry),
          getTransactionCount: jest.fn().mockResolvedValue(2),
          simulateTransaction: jest.fn().mockResolvedValue({
            chainId: config.chainId,
            blockNumber: 9,
            blockHash: hash('9'),
            simulatedAt: new Date().toISOString(),
            providerIdentity: `sha256:${'a'.repeat(64)}`,
            result: 'success',
            returnDataHash: 'b'.repeat(64),
            pointInTimeOnly: true,
          }),
          getTransaction: jest.fn(),
          getTransactionReceipt: jest.fn(),
          getBlockNumber: jest.fn(),
          observeTransactionFinality: jest.fn(),
        };
        const service = createRegistryProtectionService(runtime, config, verifier);
        const containment = method === 'containReconciliation';
        const input = containment
          ? { method: 'containReconciliation' as const, tradeId: '7', incidentRef: hash('c') }
          : { method: 'refreshProtection' as const, tradeId: '7', scope: 'TRADE' as const };
        const prepared = await service.prepare(input, signer, audit);
        expect(prepared.txRequest.data).toBe(
          containment
            ? registryAbi.encodeFunctionData('containReconciliation', [7, hash('c')])
            : registryAbi.encodeFunctionData('refreshProtection', [2, 7]),
        );
        await expect(
          service.review(
            prepared.actionId,
            prepared.reviewHash,
            {
              ...reviewer,
              userId: signer.userId,
            },
            audit,
          ),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          service.review(prepared.actionId, '0'.repeat(64), reviewer, audit),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        jest.mocked(verifier.getTransactionCount).mockResolvedValueOnce(3);
        await expect(
          service.review(prepared.actionId, prepared.reviewHash, reviewer, audit),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        const seenAt = Math.ceil(Date.now() / 1000) + 3;
        const observed = { ...prepared.txRequest, blockNumber: 10 };
        if (approved) {
          const review = await service.review(
            prepared.actionId,
            prepared.reviewHash,
            reviewer,
            audit,
          );
          expect(review.reviewer.actorId).toBe(reviewer.actorId);
          await expect(
            classifyReviewedRegistryProtection(
              runtime,
              escrow,
              {
                ...observed,
                data: registryAbi.encodeFunctionData('refreshProtection', [2, 8]),
              },
              seenAt,
            ),
          ).resolves.toBe('intent_mismatch');
          await expect(
            classifyReviewedRegistryProtection(
              runtime,
              escrow,
              {
                ...observed,
                blockNumber: 9,
              },
              seenAt,
            ),
          ).resolves.toBe('intent_mismatch');
          await expect(
            classifyReviewedRegistryProtection(
              runtime,
              escrow,
              observed,
              Math.ceil(Date.parse(prepared.expiresAt) / 1000),
            ),
          ).resolves.toBe('late_broadcast');
        }
        const block = { number: 10, hash: hash('a'), timestamp: seenAt };
        const event = containment
          ? registryAbi.encodeEventLog('ReconciliationContained', [7, hash('c'), 1, 3, hash('d')])
          : registryAbi.encodeEventLog('ProtectionAdvanced', [2, 7, 3]);
        const log = {
          ...event,
          address: registry,
          blockNumber: 10,
          blockHash: block.hash,
          transactionHash: hash('b'),
          index: 0,
          removed: false,
        };
        jest.mocked(createManagedRpcProvider).mockReturnValue({
          getNetwork: async () => ({ chainId: BigInt(config.chainId) }),
          getBlock: async () => block,
          call: async ({ to }: { to: string }) =>
            to === escrow
              ? escrowAbi.encodeFunctionResult('recoveryRegistry', [registry])
              : registryAbi.encodeFunctionResult('escrow', [escrow]),
          getLogs: async ({ topics }: { topics: string[][] }) =>
            topics[0].includes(log.topics[0]) ? [log] : [],
          getTransaction: async () => ({
            ...observed,
            hash: log.transactionHash,
            blockHash: block.hash,
            value: 0n,
          }),
          getTransactionReceipt: async () => ({
            status: 1,
            hash: log.transactionHash,
            blockHash: block.hash,
            logs: [log],
          }),
        } as unknown as ReturnType<typeof createManagedRpcProvider>);
        const scan = createGovernanceActivityMonitor(runtime, config, 10);
        await scan();
        await scan();
        const alerts = await pool.query('SELECT classification FROM governance_alert_outbox');
        expect(alerts.rows).toEqual(approved ? [] : [{ classification: 'unmatched' }]);
      } finally {
        await Promise.all([runtime.end(), pool.end()]);
      }
    });
  },
  45_000,
);
