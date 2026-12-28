import { createGatewayShutdown } from './serverShutdown';
import { createUserActionInventoryReader } from './core/userActionEngine/inventory';
import { resolveUserActionRetirementDependency } from './config/userActionRetirement';
import { loadReconciliationEvidenceConfig } from './config/reconciliationEvidenceConfig';
import {
  createContainmentEvidenceService,
  UNCONFIGURED_CONTAINMENT_EVIDENCE,
} from './core/containmentEvidence';
import { createPostgresGovernanceActionStore } from './core/governancePostgresStore';
import { createReconciliationContainmentRouter } from './routes/reconciliationContainments';
import { createPostgresFreezeReviewStore } from './core/freezeReviewStore';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Router } from 'express';
import { createHttpRateLimiter } from '@agroasys/shared-edge';
import { assertRpcEndpointsReachable, redactRpcUrlForLogs } from '@agroasys/sdk';
import { createPool, closeConnection, testConnection } from './database/index';
import { loadConfig } from './config/env';
import { createApp } from './app';
import { AccessLogService } from './core/accessLogService';
import { createPostgresAccessLogStore } from './core/accessLogStore';
import { createPostgresAuditLogStore } from './core/auditLogStore';
import { createPostgresAuditFeedStore } from './core/auditFeedStore';
import { createAuthSessionClient } from './core/authSessionClient';
import { createPostgresComplianceStore } from './core/complianceStore';
import { ComplianceService } from './core/complianceService';
import { createPostgresComplianceWriteStore } from './core/complianceWriteStore';
import { GatewayEvidenceBundleService } from './core/evidenceBundleService';
import { createPostgresEvidenceBundleStore } from './core/evidenceBundleStore';
import {
  GatewayErrorHandlerWorkflow,
  GatewayFailedOperationReplayer,
} from './core/errorHandlerWorkflow';
import { createPostgresFailedOperationStore } from './core/failedOperationStore';
import { createPostgresIdempotencyStore } from './core/idempotencyStore';
import { OperatorSettingsReadService } from './core/operatorSettingsReadService';
import { createPostgresRoleAssignmentStore } from './core/roleAssignmentStore';
import {
  createGatewayServiceAuthNonceStore,
  createPostgresSettlementStore,
} from './core/settlementStore';
import { createServiceApiKeyLookup } from './core/serviceAuth';
import { SettlementCallbackDispatcher } from './core/settlementCallbackDispatcher';
import { createConfiguredGaslessSettlementService } from './core/gaslessSettlementServiceFactory';
import { createPostgresManagedSignerValidationRecorder } from './core/managedSignerAuditStore';
import { createGaslessTransactionOutcomeRuntime } from './core/gaslessTransactionOutcomeRuntime';
import { SettlementService } from './core/settlementService';
import { TradeDisputeService } from './core/tradeDisputes';
import { TradeReadService } from './core/tradeReadService';
import { IndexerGraphqlClient } from './core/indexerGraphqlClient';
import { createGovernanceRuntime } from './governanceRuntime';
import { EvidenceReadService } from './core/evidenceReadService';
import { OperationsSummaryService } from './core/operationsSummaryService';
import { createOperationsDiagnosticReaders } from './core/operationsDiagnosticReaders';
import { OverviewService } from './core/overviewService';
import { TreasuryHistoryService } from './core/treasuryHistory';
import { TreasuryReadService } from './core/treasuryReadService';
import { TreasuryWorkflowService } from './core/treasuryWorkflowService';
import { ReconciliationReadService } from './core/reconciliationReadService';
import { RicardianClient } from './core/ricardianClient';
import { createConfiguredDownstreamServiceRegistry } from './core/configuredServiceRegistry';
import { ServiceOrchestrator } from './core/serviceOrchestrator';
import { OracleTriggerOperations } from './core/oracleTriggerOperations';
import { OracleSettlementProgressionService } from './core/oracleSettlementProgressionService';
import { Logger } from './logging/logger';
import { createAccessLogRouter } from './routes/accessLogs';
import { createCapabilitiesRouter } from './routes/capabilities';
import { createComplianceRouter } from './routes/compliance';
import { createSettlementTemplateRouter } from './routes/settlementTemplates';
import { createPostgresSettlementTemplateStore } from './core/settlementTemplateStore';
import { createPostgresTemplateActivationStore } from './core/settlementTemplateActivationStore';
import { createDashboardSettlementRouter } from './routes/dashboardSettlement';
import { createEvidenceBundleRouter } from './routes/evidenceBundles';
import { createOperationsRouter } from './routes/operations';
import { createOverviewRouter } from './routes/overview';
import { createReconciliationRouter } from './routes/reconciliation';
import { createRicardianRouter } from './routes/ricardian';
import { createSettingsRouter } from './routes/settings';
import { createSettlementRouter } from './routes/settlement';
import { createTreasuryRouter } from './routes/treasury';
import { createTradeRouter } from './routes/trades';
import { gatewayRateLimitPolicy } from './httpSecurity';
import { createGatewayReadinessCheck, loadPackageVersion } from './serverReadiness';

const config = loadConfig();
const pool = createPool(config);
const authSessionClient = createAuthSessionClient(config);
const accessLogStore = createPostgresAccessLogStore(pool);
const accessLogService = new AccessLogService(accessLogStore);
const auditLogStore = createPostgresAuditLogStore(pool);
const managedSignerValidationRecorder = createPostgresManagedSignerValidationRecorder(pool);
const auditFeedStore = createPostgresAuditFeedStore(pool);
const complianceStore = createPostgresComplianceStore(pool);
const complianceWriteStore = createPostgresComplianceWriteStore(pool, complianceStore);
const complianceService = new ComplianceService(complianceStore, complianceWriteStore);
const evidenceBundleStore = createPostgresEvidenceBundleStore(pool);
const governanceRuntime = createGovernanceRuntime(config, pool);
// Cotsel#951: signed reconciliation evidence, verified by the gateway itself.
const reconciliationEvidenceConfig = loadReconciliationEvidenceConfig(
  config.reconciliationBaseUrl,
  {
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
  },
);
const containmentEvidence = reconciliationEvidenceConfig
  ? createContainmentEvidenceService(reconciliationEvidenceConfig)
  : UNCONFIGURED_CONTAINMENT_EVIDENCE;
const { governanceStatusService } = governanceRuntime;
const failedOperationStore = createPostgresFailedOperationStore(pool);
const errorHandlerWorkflow = new GatewayErrorHandlerWorkflow(failedOperationStore, auditLogStore);
const idempotencyStore = createPostgresIdempotencyStore(
  pool,
  config.idempotencyLeaseDurationMs ?? 300_000,
);
const roleAssignmentStore = createPostgresRoleAssignmentStore(pool);
const settlementStore = createPostgresSettlementStore(pool);
const settlementTemplateStore = createPostgresSettlementTemplateStore(pool);
const settlementTemplateActivationStore = createPostgresTemplateActivationStore(pool, {
  activationAllowlist: config.settlementTemplateActivationAllowlist,
});
const settlementNonceStore = createGatewayServiceAuthNonceStore(pool);
const settlementServiceApiKeyLookup = createServiceApiKeyLookup(
  config.settlementServiceAuthApiKeysJson,
);
const settlementService = new SettlementService(config, settlementStore);
const gaslessTransactionOutcomeRuntime = createGaslessTransactionOutcomeRuntime(
  config,
  pool,
  settlementStore,
  settlementService,
);
const retirementEvidence = resolveUserActionRetirementDependency(config);
if (
  !retirementEvidence &&
  (config.userActionRetirementEvidenceUrl || config.userActionRetirementOwningServiceId)
) {
  Logger.warn('User-action retirement dependency is unavailable', {
    reason: 'user_action_retirement_dependency_unavailable',
  });
}
const gaslessSettlementService = createConfiguredGaslessSettlementService(
  config,
  pool,
  settlementService,
  settlementStore,
  managedSignerValidationRecorder,
  gaslessTransactionOutcomeRuntime.recorder,
  retirementEvidence,
);
const settlementCallbackDispatcher = new SettlementCallbackDispatcher(config, settlementStore, {
  failedOperationWorkflow: errorHandlerWorkflow,
});
const failedOperationReplayer = new GatewayFailedOperationReplayer(
  failedOperationStore,
  complianceService,
  settlementCallbackDispatcher,
);
const treasuryReadService = new TreasuryReadService(governanceStatusService);
const reconciliationReadService = ReconciliationReadService.fromPostgres(settlementStore, pool);
const downstreamServiceRegistry = createConfiguredDownstreamServiceRegistry(config);
const orchestrator = new ServiceOrchestrator(downstreamServiceRegistry);
const oracleSettlementProgressionService = new OracleSettlementProgressionService(
  settlementStore,
  orchestrator,
  settlementService,
  () => new Date(),
  config,
);
const treasuryWorkflowService = new TreasuryWorkflowService(orchestrator, auditLogStore, {
  pool,
  config,
});
const indexerClient = new IndexerGraphqlClient(
  config.indexerGraphqlUrl,
  config.indexerRequestTimeoutMs,
);
const tradeReadService = new TradeReadService(
  indexerClient,
  complianceStore,
  settlementStore,
  config.explorerBaseUrl,
);
const overviewService = new OverviewService(
  indexerClient,
  governanceStatusService,
  complianceStore,
);
const settingsReadService = new OperatorSettingsReadService(roleAssignmentStore, auditFeedStore);
const ricardianClient = new RicardianClient(orchestrator);
const evidenceReadService = new EvidenceReadService(
  tradeReadService,
  settlementStore,
  ricardianClient,
  complianceStore,
);
const evidenceBundleService = new GatewayEvidenceBundleService(
  evidenceBundleStore,
  tradeReadService,
  complianceStore,
  config.ricardianBaseUrl,
);

const operationsSummaryService = new OperationsSummaryService([
  {
    key: 'oracle',
    name: 'Oracle',
    source: 'oracle_http',
    staleAfterMs: 120_000,
    timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
    check: config.oracleBaseUrl ? async () => orchestrator.probeHealth('oracle') : undefined,
  },
  {
    key: 'indexer',
    name: 'Indexer',
    source: 'indexer_graphql',
    staleAfterMs: 120_000,
    timeoutMs: config.indexerRequestTimeoutMs,
    check: async () => indexerClient.checkHealth(120_000),
  },
  {
    key: 'reconciliation',
    name: 'Reconciliation',
    source: 'reconciliation_http',
    staleAfterMs: 120_000,
    timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
    check: config.reconciliationBaseUrl
      ? async () => orchestrator.probeHealth('reconciliation')
      : undefined,
  },
  {
    key: 'treasury',
    name: 'Treasury',
    source: 'treasury_http',
    staleAfterMs: 120_000,
    timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
    check: config.treasuryBaseUrl ? async () => orchestrator.probeHealth('treasury') : undefined,
  },
  {
    key: 'ricardian',
    name: 'Ricardian Engine',
    source: 'ricardian_http',
    staleAfterMs: 120_000,
    timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
    check: config.ricardianBaseUrl ? async () => orchestrator.probeHealth('ricardian') : undefined,
  },
  {
    key: 'notifications',
    name: 'Notifications',
    source: 'notifications_http',
    staleAfterMs: 120_000,
    timeoutMs: config.downstreamReadTimeoutMs ?? 5_000,
    check: config.notificationsBaseUrl
      ? async () => orchestrator.probeHealth('notifications')
      : undefined,
  },
]);

const readinessCheck = createGatewayReadinessCheck({
  auth: (requestId) => authSessionClient.checkReadiness(requestId),
  database: () => testConnection(pool),
  governance: () => governanceStatusService.checkReadiness(),
  indexer: () => tradeReadService.checkReadiness(),
  gaslessRelayer: gaslessSettlementService?.getRelayerReadiness.bind(gaslessSettlementService),
  config,
});

async function bootstrap(): Promise<void> {
  Logger.info('Validating RPC endpoints for gateway startup', {
    rpcUrl: redactRpcUrlForLogs(config.rpcUrl),
    fallbackRpcUrls: config.rpcFallbackUrls.map(redactRpcUrlForLogs),
  });
  await assertRpcEndpointsReachable([config.rpcUrl, ...config.rpcFallbackUrls], {
    expectedChainId: config.chainId,
  });

  Logger.info('Initializing gateway database');
  await testConnection(pool);
  const requestRateLimiter = await createHttpRateLimiter({
    enabled: config.rateLimitEnabled,
    redisUrl: config.rateLimitRedisUrl,
    nodeEnv: config.nodeEnv,
    keyPrefix: 'gateway',
    classifyRoute: gatewayRateLimitPolicy,
    logger: Logger,
    failOpenOnStoreError: Boolean(config.rateLimitFailOpen),
    onStoreError: (event) => {
      Logger.warn('Gateway rate limiter degraded', {
        eventType: event.failOpen
          ? 'gateway.rate_limiter_fail_open'
          : 'gateway.rate_limiter_fail_closed',
        keyPrefix: event.keyPrefix,
        method: event.method,
        path: event.path,
      });
    },
  });

  const extraRouter = Router();
  extraRouter.use(
    createSettlementRouter({
      config,
      settlementService,
      settlementStore,
      gaslessSettlementService,
      gaslessTransactionOutcomes: gaslessTransactionOutcomeRuntime.recorder,
      readUserActionInventory: createUserActionInventoryReader(pool),
      oracleSettlementProgressionService,
      ricardianClient,
      nonceStore: settlementNonceStore,
      idempotencyStore,
      lookupServiceApiKey: settlementServiceApiKeyLookup,
    }),
  );
  extraRouter.use(
    createCapabilitiesRouter({
      authSessionClient,
      config,
    }),
  );
  extraRouter.use(
    createAccessLogRouter({
      authSessionClient,
      config,
      accessLogService,
      idempotencyStore,
    }),
  );
  extraRouter.use(
    createComplianceRouter({
      authSessionClient,
      config,
      complianceService,
      idempotencyStore,
      failedOperationWorkflow: errorHandlerWorkflow,
      auditLogStore,
    }),
  );
  extraRouter.use(
    createSettlementTemplateRouter({
      authSessionClient,
      config,
      templateStore: settlementTemplateStore,
      activationStore: settlementTemplateActivationStore,
      idempotencyStore,
      auditLogStore,
    }),
  );
  extraRouter.use(
    createEvidenceBundleRouter({
      authSessionClient,
      config,
      evidenceBundleService,
      idempotencyStore,
    }),
  );
  extraRouter.use(
    governanceRuntime.createRouter(authSessionClient, idempotencyStore, containmentEvidence),
  );
  extraRouter.use(
    createReconciliationContainmentRouter({
      governanceActionStore: createPostgresGovernanceActionStore(pool),
      authSessionClient,
      config,
      containmentEvidence,
      freezeReviewStore: createPostgresFreezeReviewStore(pool),
    }),
  );
  extraRouter.use(
    createTreasuryRouter({
      authSessionClient,
      config,
      treasuryReadService,
      treasuryWorkflowService,
      treasuryHistory: new TreasuryHistoryService(orchestrator),
      auditLogStore,
    }),
  );
  extraRouter.use(
    createTradeRouter({
      authSessionClient,
      config,
      tradeReadService,
      tradeDisputeService: new TradeDisputeService(indexerClient),
    }),
  );
  extraRouter.use(
    createReconciliationRouter({
      authSessionClient,
      config,
      reconciliationReadService,
    }),
  );
  extraRouter.use(
    createRicardianRouter({
      authSessionClient,
      config,
      evidenceReadService,
    }),
  );
  extraRouter.use(
    createSettingsRouter({
      authSessionClient,
      config,
      settingsReadService,
    }),
  );
  extraRouter.use(
    createDashboardSettlementRouter({
      authSessionClient,
      config,
      gaslessSettlementService,
      idempotencyStore,
    }),
  );
  extraRouter.use(
    createOverviewRouter({
      authSessionClient,
      config,
      overviewService,
    }),
  );
  extraRouter.use(
    createOperationsRouter({
      authSessionClient,
      config,
      auditLogStore,
      operationsSummaryService,
      ...createOperationsDiagnosticReaders(config, loadPackageVersion(), pool, orchestrator),
      gaslessSettlementService,
      oracleTriggerOperator: new OracleTriggerOperations(
        orchestrator,
        { settlementStore, complianceStore, progression: oracleSettlementProgressionService },
        auditLogStore,
      ),
      failedOperationStore,
      failedOperationReplayer,
      idempotencyStore,
    }),
  );

  const app = createApp(config, {
    version: loadPackageVersion(),
    commitSha: config.commitSha,
    buildTime: config.buildTime,
    readinessCheck,
    requestRateLimitMiddleware: requestRateLimiter.middleware,
    extraRouter,
  });

  const server = app.listen(config.port, () => {
    Logger.info('Dashboard gateway started', {
      route: '/api/dashboard-gateway/v1',
      port: config.port,
      authBaseUrl: config.authBaseUrl,
      mutationsEnabled: config.enableMutations,
      allowlistSize: config.writeAllowlist.length,
    });
  });
  const backgroundRuntimes = [
    settlementCallbackDispatcher,
    gaslessTransactionOutcomeRuntime,
    governanceRuntime,
  ];
  for (const runtime of backgroundRuntimes) runtime.start();
  gaslessSettlementService?.createTradeCommands?.start();

  const shutdown = createGatewayShutdown({
    server,
    stopBackground: () => backgroundRuntimes.forEach((runtime) => runtime.stop()),
    stopCommands: async () => {
      await gaslessSettlementService?.createTradeCommands?.stop();
    },
    closeDependencies: async () => {
      await requestRateLimiter.close();
      await containmentEvidence.close();
      await closeConnection(pool);
    },
  });

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  server.on('error', (error) => {
    Logger.error('Dashboard gateway server error', error);
    void shutdown('server_error', 1);
  });
}

void bootstrap().catch(async (error) => {
  Logger.error('Failed to start dashboard gateway', error);
  await closeConnection(pool).catch(() => undefined);
  process.exit(1);
});
