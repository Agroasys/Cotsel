/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Router } from 'express';
import { GatewayConfig } from '../config/env';
import { AuthSessionClient } from '../core/authSessionClient';
import { type AccessLogReader, validateAccessLogCreateRequest } from '../core/accessLogService';
import { exportAccessLogs } from '../core/accessLogExport';
import { parseAccessLogQuery } from './accessLogQuery';
import { IdempotencyStore } from '../core/idempotencyStore';
import { GatewayError } from '../errors';
import {
  createAuthenticationMiddleware,
  requireGatewayRole,
  requireMutationWriteAccess,
} from '../middleware/auth';
import { createIdempotencyMiddleware } from '../middleware/idempotency';
import { successResponse } from '../responses';

export interface AccessLogRouterOptions {
  authSessionClient: AuthSessionClient;
  config: GatewayConfig;
  accessLogService: AccessLogReader;
  idempotencyStore: IdempotencyStore;
}

function getPathParam(value: string | string[] | undefined, field: string): string | undefined {
  if (Array.isArray(value)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', `Path parameter ${field} must be a string`);
  }

  return value;
}

export function createAccessLogRouter(options: AccessLogRouterOptions): Router {
  const router = Router();
  const authenticate = createAuthenticationMiddleware(options.authSessionClient, options.config);
  const idempotency = createIdempotencyMiddleware(options.idempotencyStore);

  router.get(
    '/access-logs',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const snapshot = await options.accessLogService.list(parseAccessLogQuery(req.query));
        res.status(200).json(successResponse(snapshot));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/access-logs/export',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        if (!req.gatewayPrincipal || !req.requestContext) {
          throw new GatewayError(
            500,
            'INTERNAL_ERROR',
            'Authenticated request context was not initialized',
          );
        }
        const snapshot = await exportAccessLogs(
          options.accessLogService,
          parseAccessLogQuery(req.query, true),
          req.gatewayPrincipal,
          req.requestContext,
          req,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Disposition', 'attachment; filename="access-log-export.json"');
        res.status(200).json(successResponse(snapshot));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/access-logs/:entryId',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const entryId = getPathParam(req.params.entryId, 'entryId')?.trim();
        if (!entryId) {
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Path parameter entryId is required');
        }

        const snapshot = await options.accessLogService.get(entryId);
        res.status(200).json(successResponse(snapshot));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/access-logs',
    authenticate,
    requireMutationWriteAccess(),
    idempotency,
    async (req, res, next) => {
      try {
        if (!req.gatewayPrincipal) {
          throw new GatewayError(401, 'AUTH_REQUIRED', 'Authentication is required');
        }

        if (!req.requestContext) {
          throw new GatewayError(500, 'INTERNAL_ERROR', 'Request context was not initialized');
        }

        const created = await options.accessLogService.record(
          validateAccessLogCreateRequest(req.body),
          req.gatewayPrincipal,
          req.requestContext,
          req,
        );
        res.status(201).json(
          successResponse({
            item: created,
            freshness: {
              source: 'gateway_access_log' as const,
              sourceFreshAt: created.createdAt,
              queriedAt: new Date().toISOString(),
              available: true,
            },
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
