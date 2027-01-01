/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Router } from 'express';
import { GatewayConfig } from '../config/env';
import { AuthSessionClient } from '../core/authSessionClient';
import type { TradeDisputeReader } from '../core/tradeDisputes';
import { parseTradeRegistryQuery } from '../core/tradeRegistryQuery';
import { TradeReadReader } from '../core/tradeReadService';
import { GatewayError } from '../errors';
import { createAuthenticationMiddleware, requireGatewayRole } from '../middleware/auth';
import { successResponse } from '../responses';

export interface TradeRouterOptions {
  authSessionClient: AuthSessionClient;
  config: GatewayConfig;
  tradeReadService: TradeReadReader;
  tradeDisputeService?: TradeDisputeReader;
}

export function createTradeRouter(options: TradeRouterOptions): Router {
  const router = Router();
  const authenticate = createAuthenticationMiddleware(options.authSessionClient, options.config);

  router.use('/trades', authenticate, requireGatewayRole('operator:read'));

  router.get('/trades', async (req, res, next) => {
    try {
      const { limit, offset, ...filters } = parseTradeRegistryQuery(req.query);
      const snapshot = await options.tradeReadService.listTradesSnapshot(limit, offset, filters);
      res.status(200).json({
        ...successResponse(snapshot.items),
        freshness: snapshot.freshness,
        pagination: snapshot.pagination,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/trades/:tradeId', async (req, res, next) => {
    try {
      const tradeId = req.params.tradeId?.trim();
      if (!tradeId) {
        throw new GatewayError(400, 'VALIDATION_ERROR', 'Path parameter tradeId is required');
      }

      const snapshot = await options.tradeReadService.getTradeSnapshot(tradeId);
      if (!snapshot.item) {
        throw new GatewayError(404, 'NOT_FOUND', 'Trade not found', { tradeId });
      }

      res.status(200).json({
        ...successResponse(snapshot.item),
        freshness: snapshot.freshness,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/trades/:tradeId/disputes', async (req, res, next) => {
    try {
      if (!options.tradeDisputeService) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Dispute records are not configured');
      }
      const { tradeId } = req.params;
      const disputes = await options.tradeDisputeService.read(tradeId);
      if (!disputes) throw new GatewayError(404, 'NOT_FOUND', 'Trade not found', { tradeId });
      res.status(200).json(successResponse(disputes));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
