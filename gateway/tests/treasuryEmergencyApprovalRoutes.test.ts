/** SPDX-License-Identifier: Apache-2.0 */
import { treasurySweepBatchReference } from '@agroasys/sdk';
import type { Pool } from 'pg';
import { createApp } from '../src/app';
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import { readExactSweepResolution } from '../src/core/treasuryPreparationEvidence';
import { TreasuryWorkflowService } from '../src/core/treasuryWorkflowService';
import { createTreasuryRouter } from '../src/routes/treasury';
import { sendInProcessRequest } from './support/inProcessHttp';
import { baseTestGatewayConfig } from './support/testConfig';
import { createTreasurySessionClient } from './support/treasurySessions';

jest.mock('../src/core/treasuryPreparationEvidence');

const signer = '0x0000000000000000000000000000000000000021';
const receiver = '0x0000000000000000000000000000000000000022';
const hash = '0x' + 'ab'.repeat(32);
const batchReference = treasurySweepBatchReference(3, 'approved-3');

test.each([
  ['prepare-execution', false, signer, 403],
  ['prepare-execution', true, receiver, 403],
  ['prepare-execution', true, signer, 200],
  ['resolve-execution', true, receiver, 403],
  ['resolve-execution', true, signer, 200],
] as const)(
  'applies the emergency signer policy to %s (governance capability %s, signer %s)',
  async (route, hasGovernance, signerWallet, expectedStatus) => {
    const routeConfig = {
      ...baseTestGatewayConfig,
      enableMutations: true,
      writeAllowlist: ['uid-admin'],
    };
    const auditLogStore = createInMemoryAuditLogStore();
    jest.mocked(readExactSweepResolution).mockResolvedValue({
      status: 'approved',
      protocol: 'escrow_v1',
      escrowAddress: baseTestGatewayConfig.escrowAddress,
      blockNumber: 25,
      blockHash: hash,
    });
    const workflow = new TreasuryWorkflowService(
      { fetch: jest.fn(), probeHealth: jest.fn() },
      auditLogStore,
      { pool: { query: jest.fn() } as unknown as Pool, config: routeConfig },
    );
    const prepareExactSweep = jest.spyOn(workflow, 'prepareExactSweep').mockResolvedValue({});
    const resolveExactSweep = jest.spyOn(workflow, 'resolveExactSweep');
    const treasuryRouter = createTreasuryRouter({
      config: routeConfig,
      authSessionClient: createTreasurySessionClient('admin', {
        capabilities: [
          'treasury:read',
          'treasury:execute_match',
          ...(hasGovernance ? (['governance:write'] as const) : []),
        ],
        signerAuthorizations: [
          {
            bindingId: 'emergency-admin',
            actionClass: 'governance',
            walletAddress: signer,
            environment: 'test',
            approvedAt: '2026-03-14T00:00:00.000Z',
            approvedBy: 'policy-owner',
            ticketRef: 'FIN-211',
            notes: null,
          },
        ],
      }),
      treasuryReadService: { getTreasurySnapshot: jest.fn() },
      treasuryWorkflowService: workflow,
    });
    const app = createApp(routeConfig, {
      version: '0.1.0',
      commitSha: 'test',
      buildTime: '2026-03-14T00:00:00.000Z',
      readinessCheck: async () => [],
      extraRouter: treasuryRouter,
    });
    const response = await sendInProcessRequest(app, {
      method: 'POST',
      path: `/api/dashboard-gateway/v1/treasury/sweep-batches/3/${route}`,
      headers: { authorization: 'Bearer sess-admin', 'content-type': 'application/json' },
      body: JSON.stringify({
        signerWallet,
        emergencyAction: 'approve',
        audit: {
          reason: 'Approve emergency sweep',
          ticketRef: 'FIN-211',
          evidenceReferences: [hash],
        },
        batchReference,
        approvalIntentHash: hash,
      }),
    });
    expect(response.status).toBe(expectedStatus);
    const service = route === 'prepare-execution' ? prepareExactSweep : resolveExactSweep;
    expect(service).toHaveBeenCalledTimes(expectedStatus === 200 ? 1 : 0);
    if (route === 'resolve-execution' && expectedStatus === 200) {
      expect(auditLogStore.entries).toEqual([
        expect.objectContaining({
          actionId: batchReference,
          actorWalletAddress: signer,
          metadata: expect.objectContaining({
            approvalIntentHash: hash,
            signerBindingId: 'emergency-admin',
            signerActionClass: 'governance',
          }),
        }),
      ]);
    }
  },
);
