/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { NextFunction, Request, Response, Router } from 'express';
import { GatewayConfig } from '../config/env';
import { AuthSessionClient } from '../core/authSessionClient';
import type { AuditLogStore } from '../core/auditLogStore';
import type { FailedOperationStore } from '../core/failedOperationStore';
import { GatewayFailedOperationReplayer } from '../core/errorHandlerWorkflow';
import type { GaslessSettlementExecutionService } from '../core/gaslessSettlementExecutionService';
import { IdempotencyStore } from '../core/idempotencyStore';
import { OperationsSummaryReader } from '../core/operationsSummaryService';
import { createAuthenticationMiddleware, requireGatewayRole } from '../middleware/auth';
import { createIdempotencyMiddleware } from '../middleware/idempotency';
import { successResponse } from '../responses';
import { GatewayError } from '../errors';
import type { OracleTriggerOperator } from '../core/oracleTriggerOperations';
import type { ChainPostureReader } from '../core/chainPosture';
import type { NotificationBacklogReader } from '../core/notificationBacklog';
import type { RelayerNonceReader } from '../core/relayerNoncePosture';
import type { OperationsDiagnosticsReader } from '../core/operationsDiagnosticsService';
import { registerCreateTradeRecoveryRoutes } from './createTradeRecovery';
import { registerFailedOperationRoutes } from './failedOperations';
import { registerOperationsDiagnosticRoutes } from './operationsDiagnostics';
import { registerOracleTriggerRoutes } from './oracleTriggers';

export interface OperationsRouterOptions {
  authSessionClient: AuthSessionClient;
  config: GatewayConfig;
  operationsSummaryService: OperationsSummaryReader;
  operationsDiagnosticsService?: OperationsDiagnosticsReader;
  chainPostureService?: ChainPostureReader;
  relayerNonceService?: RelayerNonceReader;
  notificationBacklogService?: NotificationBacklogReader;
  gaslessSettlementService?: GaslessSettlementExecutionService | null;
  oracleTriggerOperator?: OracleTriggerOperator;
  failedOperationStore?: FailedOperationStore | null;
  failedOperationReplayer?: GatewayFailedOperationReplayer | null;
  idempotencyStore?: IdempotencyStore | null;
  auditLogStore?: AuditLogStore;
}

export function createOperationsRouter(options: OperationsRouterOptions): Router {
  const router = Router();
  const authenticate = createAuthenticationMiddleware(options.authSessionClient, options.config);
  const replayIdempotency = options.idempotencyStore
    ? createIdempotencyMiddleware(options.idempotencyStore)
    : (_req: Request, _res: Response, next: NextFunction) =>
        next(
          new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Operation idempotency is not configured'),
        );

  router.use('/operations', authenticate, requireGatewayRole('operator:read'));
  registerCreateTradeRecoveryRoutes(router, options, replayIdempotency);

  const respondWithOperationsSummary = async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const snapshot = await options.operationsSummaryService.getOperationsSummary();
      res.status(200).json(successResponse(snapshot));
    } catch (error) {
      next(error);
    }
  };

  registerOperationsDiagnosticRoutes(router, {
    diagnostics: options.operationsDiagnosticsService,
    chainPosture: options.chainPostureService,
    relayerNonces: options.relayerNonceService,
    notifications: options.notificationBacklogService,
  });

  router.get('/operations', respondWithOperationsSummary);
  router.get('/operations/summary', respondWithOperationsSummary);
  router.get('/operations/gasless-relayer/readiness', (_req, res) => {
    if (!options.gaslessSettlementService) {
      res.status(200).json(
        successResponse({
          enabled: false,
          state: 'disabled',
          generatedAt: new Date().toISOString(),
          reason: 'GATEWAY_GASLESS_EXECUTION_ENABLED is false',
        }),
      );
      return;
    }

    res.status(200).json(successResponse(options.gaslessSettlementService.getRelayerReadiness()));
  });

  registerFailedOperationRoutes(router, options, replayIdempotency);
  registerOracleTriggerRoutes(router, options, replayIdempotency);

  return router;
}
