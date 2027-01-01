/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Pool } from 'pg';
import { ZeroAddress } from 'ethers';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { createClearanceEpisodeReader } from './core/governanceClearanceReview';
import type { ContainmentEvidenceService } from './core/containmentEvidence';
import type { GatewayConfig } from './config/env';
import type { AuthSessionClient } from './core/authSessionClient';
import {
  createGovernanceActivityMonitor,
  reportGovernanceScanFailure,
} from './core/governanceActivityMonitor';
import {
  cloudWatchGovernanceAlerts,
  deliverGovernanceAlerts,
} from './core/governanceAlertDelivery';
import { GovernanceDirectSignMonitor } from './core/governanceDirectSignMonitor';
import { GovernanceMutationService } from './core/governanceMutationService';
import { createPostgresGovernanceActionStore } from './core/governancePostgresStore';
import { createPostgresGovernanceTransitionStore } from './core/governancePostgresTransitionStore';
import { createApprovalSimulation } from './core/governanceStatusFactory';
import { createGovernanceStatusService } from './core/governanceStatusService';
import { createDefaultTransactionVerifier } from './core/governanceTransactionVerifier';
import { createPostgresGovernanceWriteStore } from './core/governanceWriteStore';
import type { IdempotencyStore } from './core/idempotencyStore';
import { createGovernanceRouter } from './routes/governance';
import { createPostgresAuditLogStore } from './core/auditLogStore';
import { createPostgresFreezeReviewStore } from './core/freezeReviewStore';
import { Logger } from './logging/logger';
import { createRegistryProtectionService } from './core/governanceRegistryProtection';

export function createGovernanceRuntime(config: GatewayConfig, pool: Pool) {
  const governanceActionStore = createPostgresGovernanceActionStore(pool);
  const governanceWriteStore = createPostgresGovernanceWriteStore(pool, governanceActionStore);
  const governanceTransitionStore = createPostgresGovernanceTransitionStore(pool);
  const auditLogStore = createPostgresAuditLogStore(pool);
  const verifier = createDefaultTransactionVerifier(config);
  const governanceMutationService = new GovernanceMutationService(
    config,
    governanceActionStore,
    governanceWriteStore,
    governanceTransitionStore,
    verifier,
  );
  const scan = config.governanceActivityStartBlock
    ? createGovernanceActivityMonitor(pool, config, config.governanceActivityStartBlock)
    : undefined;
  const scanOrderEscrow = config.orderEscrowV2DeploymentBlock
    ? createGovernanceActivityMonitor(pool, config, config.orderEscrowV2DeploymentBlock, 'order_v2')
    : undefined;
  const publish =
    config.governanceAlertLogGroup && config.governanceAlertLogStream
      ? cloudWatchGovernanceAlerts(config.governanceAlertLogGroup, config.governanceAlertLogStream)
      : undefined;
  const monitor = new GovernanceDirectSignMonitor(governanceTransitionStore, verifier, {
    scanFinalizedActivity: async () => {
      if (publish) {
        await deliverGovernanceAlerts(pool, publish).catch(() =>
          reportGovernanceScanFailure('Persisted governance alerts could not be delivered'),
        );
      }
      // A failure of one version must not stop the scan of the other.
      await scanOrderEscrow?.().catch((error: unknown) =>
        reportGovernanceScanFailure('Finalized scan of the order escrow failed', undefined, error),
      );
      await scan?.();
    },
  });
  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
    stallTimeoutMs: Math.max(250, Math.floor(config.rpcReadTimeoutMs / 2)),
  });
  const governanceStatusService = createGovernanceStatusService(config, provider);
  const readClearanceEpisode = createClearanceEpisodeReader(config, provider);

  return {
    governanceStatusService,
    createRouter: (
      authSessionClient: AuthSessionClient,
      idempotencyStore: IdempotencyStore,
      containmentEvidence?: ContainmentEvidenceService,
    ) =>
      createGovernanceRouter({
        authSessionClient,
        config,
        governanceStatusService,
        simulateApproval: createApprovalSimulation(config, provider),
        governanceActionStore,
        governanceMutationService,
        idempotencyStore,
        auditLogStore,
        containmentEvidence,
        readClearanceEpisode,
        freezeReviewStore: createPostgresFreezeReviewStore(pool),
        registryProtection: createRegistryProtectionService(pool, config, verifier),
      }),
    start: () => {
      if (!scan && config.escrowAddress !== ZeroAddress) {
        Logger.error('Finalized governance scan requires GATEWAY_GOVERNANCE_ACTIVITY_START_BLOCK', {
          eventType: 'governance.activity_scan_failed',
          chainId: config.chainId,
          escrowAddress: config.escrowAddress,
        });
      }
      if (scan && !publish) {
        reportGovernanceScanFailure(
          'Governance alert delivery requires its CloudWatch log group and stream',
        );
      }
      monitor.start();
    },
    stop: () => monitor.stop(),
  };
}
