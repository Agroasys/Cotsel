/** SPDX-License-Identifier: Apache-2.0 */
import type { Router } from 'express';
import { NOTIFICATION_OWNERS, type NotificationBacklogReader } from '../core/notificationBacklog';
import type { ChainPostureReader } from '../core/chainPosture';
import type { OperationsDiagnosticsReader } from '../core/operationsDiagnosticsService';
import type { RelayerNonceReader } from '../core/relayerNoncePosture';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import { parsePageQuery } from './queryIntegers';

/** Mounted behind the existing /operations authentication and operator-read boundary. */
export function registerOperationsDiagnosticRoutes(
  router: Router,
  readers: {
    diagnostics?: OperationsDiagnosticsReader;
    chainPosture?: ChainPostureReader;
    relayerNonces?: RelayerNonceReader;
    notifications?: NotificationBacklogReader;
  },
): void {
  const configured = <T>(reader: T | undefined): T => {
    if (!reader)
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Operations diagnostics are not configured',
      );
    return reader;
  };
  const requireReader = () => configured(readers.diagnostics);
  router.get('/operations/chain-posture', async (_req, res, next) => {
    try {
      res
        .status(200)
        .json(successResponse(await configured(readers.chainPosture).getChainPosture()));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/notifications', async (_req, res, next) => {
    try {
      res
        .status(200)
        .json(successResponse({ services: await configured(readers.notifications).getSummary() }));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/notifications/:service', async (req, res, next) => {
    try {
      const service = NOTIFICATION_OWNERS.find((owner) => owner === req.params.service);
      if (!service)
        throw new GatewayError(400, 'VALIDATION_ERROR', 'Unknown notification service', {
          allowed: NOTIFICATION_OWNERS,
        });
      const page = parsePageQuery(req.query);
      res
        .status(200)
        .json(successResponse(await configured(readers.notifications).getPage(service, page)));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/gasless-relayer/nonces', async (_req, res, next) => {
    try {
      res
        .status(200)
        .json(successResponse(await configured(readers.relayerNonces).getNoncePosture()));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/diagnostics', async (_req, res, next) => {
    try {
      res.status(200).json(successResponse(await requireReader().getDiagnostics()));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/gasless-relayer/attempts', async (req, res, next) => {
    try {
      const { limit, offset } = parsePageQuery(req.query);
      const handoffId = req.query.handoffId;
      if (
        handoffId !== undefined &&
        (typeof handoffId !== 'string' || !handoffId.trim() || handoffId.length > 200)
      )
        throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid handoffId');
      res.status(200).json(
        successResponse(
          await requireReader().listRelayerAttempts({
            limit,
            offset,
            ...(handoffId ? { handoffId: String(handoffId).trim() } : {}),
          }),
        ),
      );
    } catch (error) {
      next(error);
    }
  });
}
