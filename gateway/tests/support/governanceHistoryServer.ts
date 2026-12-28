/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Server } from 'http';
import { Router } from 'express';
import { createApp } from '../../src/app';
import type { GatewayConfig } from '../../src/config/env';

import { createGovernanceRouter } from '../../src/routes/governance';
import type { AuthSessionClient, SignerAuthorization } from '../../src/core/authSessionClient';
import type { GovernanceMutationPreflightReader } from '../../src/core/governanceStatusService';
import { createInMemoryGovernanceActionStore } from '../../src/core/governanceInMemoryStore';
import { createInMemoryAuditLogStore } from '../../src/core/auditLogStore';
import { createPassthroughGovernanceWriteStore } from '../../src/core/governanceWriteStore';
import { GovernanceMutationService } from '../../src/core/governanceMutationService';
import type { GovernanceTransactionVerifier } from '../../src/core/governanceMutationTypes';
import { createInMemoryIdempotencyStore } from '../../src/core/idempotencyStore';
import { createInMemoryGovernanceTransitionStore } from '../../src/core/governanceTransitionStore';
import { UNCONFIGURED_CONTAINMENT_EVIDENCE } from '../../src/core/containmentEvidence';
import { freshStepUp } from './stepUp';
import type { SessionAuthentication } from '../../src/core/authSessionClient';

const config: GatewayConfig = {
  port: 3600,
  dbHost: 'localhost',
  dbPort: 5432,
  dbName: 'agroasys_gateway',
  dbUser: 'postgres',
  dbPassword: 'postgres',
  authBaseUrl: 'http://127.0.0.1:3005',
  authRequestTimeoutMs: 5000,
  indexerGraphqlUrl: 'http://127.0.0.1:4350/graphql',
  indexerRequestTimeoutMs: 5000,
  rpcUrl: 'http://127.0.0.1:8545',
  rpcFallbackUrls: [],
  rpcReadTimeoutMs: 8000,
  chainId: 31337,
  escrowAddress: '0x0000000000000000000000000000000000000000',
  usdcAddress: '0x0000000000000000000000000000000000000888',
  operatorSignerEnvironment: 'staging',
  enableMutations: true,
  writeAllowlist: ['acct-admin'],
  governancePreparationTtlSeconds: 86400,
  settlementIngressEnabled: false,
  settlementServiceAuthApiKeysJson: '[]',
  settlementServiceAuthMaxSkewSeconds: 300,
  settlementServiceAuthNonceTtlSeconds: 600,
  settlementCallbackEnabled: false,
  settlementCallbackRequestTimeoutMs: 5000,
  settlementCallbackPollIntervalMs: 5000,
  settlementCallbackMaxAttempts: 8,
  settlementCallbackInitialBackoffMs: 2000,
  settlementCallbackMaxBackoffMs: 60000,
  commitSha: 'abc1234',
  buildTime: '2026-03-07T00:00:00.000Z',
  nodeEnv: 'test',
  corsAllowedOrigins: [],
  corsAllowNoOrigin: true,
  rateLimitEnabled: true,
  contractAddressRequired: true,
  allowInsecureDownstreamAuth: true,
};

export async function startServer(
  sessionRole: 'admin' | 'buyer' | null,
  signerAuthorizations: SignerAuthorization[] = [],
  refreshedSignerAuthorizations?: SignerAuthorization[],
  authentication: SessionAuthentication = freshStepUp(),
  participantWallet: string | null = null,
) {
  let resolutionCount = 0;
  const authSessionClient: AuthSessionClient = {
    resolveSession: jest.fn().mockImplementation(async () => {
      resolutionCount += 1;
      if (sessionRole === null) {
        return null;
      }

      return {
        userId: `uid-${sessionRole}`,
        accountId: `acct-${sessionRole}`,
        walletAddress: participantWallet,
        role: sessionRole,
        capabilities: sessionRole === 'admin' ? ['governance:write'] : [],
        signerAuthorizations:
          resolutionCount > 1 && refreshedSignerAuthorizations !== undefined
            ? refreshedSignerAuthorizations
            : signerAuthorizations,
        breakGlass: {
          active: false,
          role: null,
          expiresAt: null,
          grantedAt: null,
          grantedBy: null,
          reason: null,
          revokedAt: null,
          revokedBy: null,
          reviewedAt: null,
          reviewedBy: null,
          reviewStatus: 'none',
        },
        authentication,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60000,
      };
    }),
    checkReadiness: jest.fn(),
  };

  const governanceStatusService: GovernanceMutationPreflightReader = {
    checkReadiness: jest.fn(),
    getGovernanceStatus: jest.fn().mockResolvedValue({
      paused: false,
      claimsPaused: false,
      oracleActive: true,
      oracleAddress: '0x0000000000000000000000000000000000000011',
      treasuryAddress: '0x0000000000000000000000000000000000000022',
      treasuryPayoutAddress: '0x0000000000000000000000000000000000000033',
      governanceApprovalsRequired: 2,
      governanceTimelockSeconds: 86400,
      requiredAdminCount: 1,
      hasActiveUnpauseProposal: false,
      activeUnpauseApprovals: 0,
      activeOracleProposalIds: [7],
      activeTreasuryPayoutReceiverProposalIds: [],
    }),
    getApprovalThreshold: jest.fn().mockResolvedValue(2),
    getUnpauseProposalState: jest.fn(),
    getOracleProposalState: jest.fn(),
    getTreasuryPayoutReceiverProposalState: jest.fn(),
    getTreasuryClaimableBalance: jest.fn(),
    hasApprovedUnpause: jest.fn(),
    hasApprovedOracleProposal: jest.fn(),
    hasApprovedTreasuryPayoutReceiverProposal: jest.fn(),
  };

  const governanceActionStore = createInMemoryGovernanceActionStore();
  const governanceAuditStore = createInMemoryAuditLogStore();
  const governanceWriteStore = createPassthroughGovernanceWriteStore(
    governanceActionStore,
    governanceAuditStore,
  );
  const governanceTransitionStore = createInMemoryGovernanceTransitionStore(
    governanceActionStore,
    governanceAuditStore,
  );
  const verifier: GovernanceTransactionVerifier = {
    resolveRecoveryRegistryAddress: jest.fn(
      async () => '0x0000000000000000000000000000000000000641',
    ),
    getTransactionCount: jest.fn(async () => 0),
    simulateTransaction: jest.fn(async () => ({
      chainId: 31337,
      blockNumber: 1,
      blockHash: `0x${'1'.repeat(64)}`,
      simulatedAt: new Date().toISOString(),
      providerIdentity: `sha256:${'a'.repeat(64)}`,
      result: 'success' as const,
      returnDataHash: 'b'.repeat(64),
      pointInTimeOnly: true as const,
    })),
    getTransaction: jest.fn(async () => null),
    getTransactionReceipt: jest.fn(async () => null),
    getBlockNumber: jest.fn(async () => null),
    observeTransactionFinality: jest.fn(async () => {
      throw new Error('Finality is not observed in this test');
    }),
  };

  const requireRecovery = jest.fn().mockResolvedValue({});
  const simulateApproval = jest.fn().mockResolvedValue(true);
  const router = Router();
  router.use(
    createGovernanceRouter({
      authSessionClient,
      config,
      simulateApproval,
      containmentEvidence: { ...UNCONFIGURED_CONTAINMENT_EVIDENCE, requireRecovery },
      governanceStatusService,
      governanceActionStore,
      governanceMutationService: new GovernanceMutationService(
        config,
        governanceActionStore,
        governanceWriteStore,
        governanceTransitionStore,
        verifier,
      ),
      idempotencyStore: createInMemoryIdempotencyStore(),
    }),
  );

  const app = createApp(config, {
    version: '0.1.0',
    commitSha: config.commitSha,
    buildTime: config.buildTime,
    readinessCheck: async () => [{ name: 'postgres', status: 'ok' }],
    extraRouter: router,
  });

  const server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to resolve server address');
  }

  return {
    governanceActionStore,
    governanceStatusService,
    simulateApproval,
    requireRecovery,
    server,
    baseUrl: `http://127.0.0.1:${address.port}/api/dashboard-gateway/v1`,
  };
}
