import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createCorsOptions, createHttpRateLimiter } from '@agroasys/shared-edge';
import { createServiceNotifications, type NotificationDispatcher } from '@agroasys/notifications';
import {
  assertRpcEndpointsReachable,
  redactRpcUrlForLogs,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import { config } from './config';
import { createRouter } from './api/routes';
import { OracleController } from './api/controller';
import { createRawBodyJsonParser, errorHandler } from './middleware/middleware';
import { Logger } from './utils/logger';
import { testConnection, closeConnection, pool } from './database/connection';
import { createOracleReadinessCheck } from './readiness';
import { TriggerManager } from './core/trigger-manager';
import { createPostgresOracleActionLock } from './core/oracle-action-lock';
import {
  buildContainmentGuard,
  isContainmentConfigured,
  isContainmentRequired,
  type ContainmentGuard,
} from './core/containment-guard';
import { SDKClient, type OracleSignerConfig } from './blockchain/sdk-client';
import { createOrderEscrowClient } from './order-v2/create-order-escrow-client';
import { OrderActionService } from './order-v2/order-action-service';
import { createPaymentPermitClient } from './order-v2/payment-permits';
import { OrderActionController } from './order-v2/order-routes';
import { IndexerClient } from './blockchain/indexer-client';
import { ConfirmationWorker } from './worker/confirmation-worker';
import { oracleRateLimitPolicy } from './httpSecurity';
import { createPostgresManagedSignerAuditStore } from './database/managed-signer-audit-store';
import { createPostgresOracleSigningClaim } from './database/oracle-signing-claim';

let confirmationWorker: ConfirmationWorker;
let indexerClient: IndexerClient;
let requestRateLimiterClose: (() => Promise<void>) | undefined;
let containmentGuard: ContainmentGuard | undefined;
let notificationDispatcher: NotificationDispatcher | undefined;

async function initializeDatabase(): Promise<void> {
  Logger.info('Initializing database...');
  await testConnection();
  Logger.info('Database initialized');
}

async function gracefulShutdown(signal: string): Promise<void> {
  Logger.info(`${signal} received, shutting down gracefully...`);

  try {
    if (confirmationWorker) {
      confirmationWorker.stop();
    }

    if (requestRateLimiterClose) {
      await requestRateLimiterClose();
    }

    if (indexerClient) {
      await indexerClient.close();
    }

    if (containmentGuard) {
      await containmentGuard.close();
    }

    if (notificationDispatcher) {
      await notificationDispatcher.stop();
    }

    await closeConnection();

    Logger.info('Graceful shutdown completed');
    process.exit(0);
  } catch (error) {
    Logger.error('Error during graceful shutdown', error);
    process.exit(1);
  }
}

/** `orderGate` decides whether order escrow V2 may act. The service entry point always passes the held gate. */
export async function startOracle(orderGate: OrderExecutionGate): Promise<void> {
  try {
    await initializeDatabase();

    indexerClient = new IndexerClient(config.indexerGraphqlUrl);

    // Critical Oracle alerts are committed to `notification_outbox` before a
    // webhook is tried, so an outage or restart delays a page instead of losing
    // it, and an undeliverable critical page escalates to the duty owner (H-26).
    const serviceNotifications = createServiceNotifications({
      enabled: config.notificationsEnabled,
      webhookUrl: config.notificationsWebhookUrl,
      escalationWebhookUrl: config.notificationsEscalationWebhookUrl,
      cooldownMs: config.notificationsCooldownMs,
      requestTimeoutMs: config.notificationsRequestTimeoutMs,
      executor: pool,
      logger: Logger,
    });
    const notifier = serviceNotifications.notifier;
    notificationDispatcher = serviceNotifications.dispatcher;
    notificationDispatcher.start();

    Logger.info('Validating RPC endpoints for oracle startup', {
      rpcUrl: redactRpcUrlForLogs(config.rpcUrl),
      fallbackRpcUrls: config.rpcFallbackUrls.map(redactRpcUrlForLogs),
    });
    await assertRpcEndpointsReachable([config.rpcUrl, ...config.rpcFallbackUrls], {
      expectedChainId: config.chainId,
    });

    const managedSignerAuditStore = createPostgresManagedSignerAuditStore(pool);
    const signerConfig: OracleSignerConfig = {
      custodyMode: config.oracleSignerCustodyMode,
      signingPolicy: config.oracleSigningPolicy,
      claimSigningRequest: createPostgresOracleSigningClaim(pool),
      privateKey: config.oraclePrivateKey,
      kmsSigner:
        config.oracleKmsKeyId && config.oracleKmsExpectedAddress
          ? {
              keyId: config.oracleKmsKeyId,
              expectedAddress: config.oracleKmsExpectedAddress,
              recordValidationEvidence: (record) => managedSignerAuditStore.append(record),
            }
          : undefined,
      managedSigner: config.oracleManagedSignerUrl
        ? {
            url: config.oracleManagedSignerUrl,
            apiKey: config.oracleManagedSignerApiKey,
            requestTimeoutMs: config.oracleManagedSignerRequestTimeoutMs,
            recordValidationEvidence: (record) => managedSignerAuditStore.append(record),
          }
        : undefined,
    };
    const sdkClient = new SDKClient(
      config.rpcUrl,
      config.rpcFallbackUrls,
      signerConfig,
      config.escrowAddress,
      config.usdcAddress,
      config.chainId,
      { quorum: config.rpcQuorum, stallTimeoutMs: config.rpcStallTimeoutMs },
    );
    await sdkClient.assertSignerReady();

    // Built here rather than left to the manager's default so the PRES-11
    // containment gate is visible where the service is assembled, and so its
    // connection is closed with everything else on shutdown.
    containmentGuard = buildContainmentGuard(config);

    const actionLock = createPostgresOracleActionLock(pool);
    const { orderEscrowV2Address, orderEscrowV2Codehash } = config;
    const orderClient =
      orderEscrowV2Address && orderEscrowV2Codehash
        ? createOrderEscrowClient(
            config,
            { escrowAddress: orderEscrowV2Address, codehash: orderEscrowV2Codehash },
            signerConfig,
          )
        : undefined;
    const orderActions = new OrderActionController(
      orderClient
        ? new OrderActionService({
            client: orderClient,
            gate: orderGate,
            lock: actionLock,
            containment: containmentGuard,
            requirePermit: createPaymentPermitClient(config.orderPaymentPermits),
            manualApproval: config.manualApprovalEnabled,
          })
        : null,
      orderGate,
    );

    const triggerManager = new TriggerManager(
      sdkClient,
      config.retryAttempts,
      config.retryDelay,
      notifier,
      config.manualApprovalEnabled,
      actionLock,
      containmentGuard,
    );

    const controller = new OracleController(triggerManager, orderActions);
    const requestRateLimiter = await createHttpRateLimiter({
      enabled: config.rateLimitEnabled,
      redisUrl: config.rateLimitRedisUrl,
      nodeEnv: config.nodeEnv,
      keyPrefix: 'oracle',
      classifyRoute: oracleRateLimitPolicy,
      logger: Logger,
    });
    requestRateLimiterClose = requestRateLimiter.close;

    const app = express();

    app.disable('x-powered-by');
    app.use(helmet());
    app.use(
      cors(
        createCorsOptions({
          allowedOrigins: config.corsAllowedOrigins,
          allowNoOrigin: config.corsAllowNoOrigin,
        }),
      ),
    );
    app.use(createRawBodyJsonParser());

    app.use((req, res, next) => {
      Logger.info(`${req.method} ${req.path}`, { ip: req.ip });
      next();
    });

    const activeContainmentGuard = containmentGuard;
    const readinessCheck = createOracleReadinessCheck({
      database: testConnection,
      rpc: () => sdkClient.checkRpcReadiness(),
      signer: () => sdkClient.checkSignerReadiness(),
      indexer: () => indexerClient.checkReadiness(),
      containment: () => activeContainmentGuard.checkReadiness(),
      orderEscrow: orderClient && (() => orderClient.requireReviewedCode()),
      // Governed profiles must enforce containment, so an unconfigured reader fails readiness there.
      containmentMode:
        isContainmentConfigured(config) || isContainmentRequired(config) ? 'required' : 'disabled',
    });
    const router = createRouter(controller, readinessCheck, orderActions);
    app.use('/api/oracle', requestRateLimiter.middleware, router);

    app.use(errorHandler);

    app.use((req, res) => {
      res.status(404).json({
        success: false,
        error: 'NotFound',
        message: 'Route not found',
        timestamp: new Date().toISOString(),
      });
    });

    confirmationWorker = new ConfirmationWorker(indexerClient, sdkClient, notifier, orderClient);
    confirmationWorker.start();

    app.listen(config.port, () => {
      Logger.info('Oracle service started', {
        port: config.port,
        environment: process.env.NODE_ENV || 'development',
        escrowAddress: config.escrowAddress,
        indexerGraphqlUrl: config.indexerGraphqlUrl,
      });
    });

    process.on('SIGTERM', () => {
      void gracefulShutdown('SIGTERM');
    });
    process.on('SIGINT', () => {
      void gracefulShutdown('SIGINT');
    });
  } catch (error) {
    Logger.error('Failed to start server', error);
    process.exit(1);
  }
}
