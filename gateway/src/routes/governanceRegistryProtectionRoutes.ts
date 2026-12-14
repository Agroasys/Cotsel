/** SPDX-License-Identifier: Apache-2.0 */
import type { RequestHandler, Router } from 'express';
import { validateGovernanceAuditInput } from '../core/governanceMutationValidation';
import {
  parseRegistryProtectionAction,
  presentRegistryProtection,
} from '../core/governanceRegistryProtection';
import { GatewayError } from '../errors';
import { resolveGatewayActorKey } from '../middleware/auth';
import { successResponse } from '../responses';
import type { GovernanceDirectSignRouterOptions } from './governanceDirectSignRouteTypes';
import {
  getAuthorizedGovernanceSigner,
  getMutationContext,
  getPathParam,
  type MutationRequest,
} from './governanceMutationRouteSupport';

export function registerRegistryProtectionRoutes(
  router: Router,
  idempotency: RequestHandler,
  options: GovernanceDirectSignRouterOptions,
): void {
  const service = options.registryProtection;
  if (!service) return;

  function actionIdFrom(req: MutationRequest) {
    const id = getPathParam(req.params.actionId, 'actionId') ?? '';
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
      throw new GatewayError(
        400,
        'VALIDATION_ERROR',
        'The recovery protection action ID is invalid',
      );
    }
    return id;
  }

  function actor(req: MutationRequest) {
    const { principal, requestContext } = getMutationContext(req);
    const { signerWallet, signerBinding } = getAuthorizedGovernanceSigner(
      req,
      options.config,
      'Recording a recovery registry protection decision',
    );
    return {
      actorId: resolveGatewayActorKey(principal.session),
      userId: principal.session.userId,
      walletAddress: signerWallet,
      bindingId: signerBinding.bindingId,
      requestId: requestContext.requestId,
      correlationId: requestContext.correlationId,
      route: req.originalUrl,
    };
  }

  router.post('/governance/registry-protection/prepare', idempotency, async (req, res, next) => {
    try {
      const signer = actor(req);
      const audit = validateGovernanceAuditInput(req.body);
      const preparation = await service.prepare(
        parseRegistryProtectionAction(req.body),
        signer,
        audit,
      );
      res
        .status(200)
        .json(successResponse(presentRegistryProtection(preparation.actionId, preparation)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/governance/registry-protection/:actionId', async (req, res, next) => {
    try {
      const actionId = actionIdFrom(req);
      const preparation = await service.get(actionId);
      res.status(200).json(successResponse(presentRegistryProtection(actionId, preparation)));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/governance/registry-protection/:actionId/review',
    idempotency,
    async (req, res, next) => {
      try {
        const reviewer = actor(req);
        const actionId = actionIdFrom(req);
        const reviewHash = req.body?.reviewHash;
        if (typeof reviewHash !== 'string' || !/^[a-f0-9]{64}$/.test(reviewHash)) {
          throw new GatewayError(
            400,
            'VALIDATION_ERROR',
            'The action ID and exact review hash are required',
          );
        }
        const audit = validateGovernanceAuditInput(req.body);
        const { reviewedAt, preparation } = await service.review(
          actionId,
          reviewHash,
          reviewer,
          audit,
        );
        res
          .status(200)
          .json(
            successResponse({ actionId, reviewedAt, reviewHash, txRequest: preparation.txRequest }),
          );
      } catch (error) {
        next(error);
      }
    },
  );
}
