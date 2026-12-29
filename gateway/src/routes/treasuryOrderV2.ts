/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Exceptions of order escrow V2 fees: a Treasury operator proposes a resolution, and another person with the
 * approval capability and a registered signer decides it. The same person can take back a batch that never paid out.
 */
import type { Request, Router } from 'express';
import type {
  TreasurySignerPolicyContext,
  TreasuryWorkflowClient,
} from '../core/treasuryWorkflowService';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import type { TreasuryWriteGuards } from './treasuryGuards';
import {
  parseAudit,
  parseLimit,
  parseObject,
  parseOffset,
  parseOptionalString,
  parsePositiveInt,
  parseRequiredString,
} from './treasuryRequest';

interface TreasuryOrderV2RouteOptions {
  treasuryWorkflowService: TreasuryWorkflowClient;
  guards: Pick<TreasuryWriteGuards, 'requireTreasuryPrepare' | 'requireTreasuryApprove'>;
  authorizeSigner: (
    req: Request,
    actionClass: 'treasury_approve',
    actionDescription: string,
  ) => NonNullable<TreasurySignerPolicyContext['binding']>;
}

export function registerTreasuryOrderV2Routes(
  router: Router,
  { treasuryWorkflowService, guards, authorizeSigner }: TreasuryOrderV2RouteOptions,
): void {
  router.get('/treasury/order-v2/exceptions', async (req, res, next) => {
    try {
      const result = await treasuryWorkflowService.listOrderV2Exceptions({
        limit: parseLimit(req.query.limit),
        offset: parseOffset(req.query.offset),
        requestContext: req.requestContext,
      });

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/treasury/order-v2/fee-events/:feeEventId/resolutions',
    ...guards.requireTreasuryPrepare,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body');
        const result = await treasuryWorkflowService.proposeOrderV2Resolution(
          parsePositiveInt(req.params.feeEventId, 'feeEventId'),
          {
            action: parseRequiredString(body.action, 'action'),
            finding: parseOptionalString(body.finding, 'finding'),
            components: parseComponents(body.components),
          },
          {
            ...requestOf(req),
            signerPolicy: { required: false, result: 'not_required' },
            audit: parseAudit(body.audit, true),
          },
        );

        res.status(201).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/treasury/order-v2/resolutions/:resolutionId/decision',
    ...guards.requireTreasuryApprove,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body');
        const { decision } = body;
        if (decision !== 'APPROVED' && decision !== 'REJECTED')
          throw new GatewayError(
            400,
            'VALIDATION_ERROR',
            'decision must be either APPROVED or REJECTED',
          );
        const result = await treasuryWorkflowService.decideOrderV2Resolution(
          parsePositiveInt(req.params.resolutionId, 'resolutionId'),
          decision,
          {
            ...requestOf(req),
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_approve',
              binding: authorizeSigner(
                req,
                'treasury_approve',
                'Deciding an order escrow V2 resolution',
              ),
            },
            audit: parseAudit(body.audit),
          },
        );

        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/treasury/sweep-batches/:batchId/void',
    ...guards.requireTreasuryApprove,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body');
        const result = await treasuryWorkflowService.voidSweepBatch(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            ...requestOf(req),
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_approve',
              binding: authorizeSigner(req, 'treasury_approve', 'Voiding a treasury sweep batch'),
            },
            audit: parseAudit(body.audit, true),
          },
        );

        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );
}

function requestOf(req: Request) {
  return {
    requestContext: req.requestContext,
    route: req.originalUrl || req.path,
    method: req.method,
    sessionReference: req.gatewayPrincipal!.sessionReference,
    session: req.gatewayPrincipal!.session,
  };
}

function parseComponents(raw: unknown) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw))
    throw new GatewayError(400, 'VALIDATION_ERROR', 'components must be a list');
  return raw.map((item, index) => {
    const part = parseObject(item, `components[${index}]`);
    return {
      componentType: parseRequiredString(part.componentType, `components[${index}].componentType`),
      amountRaw: parseRequiredString(part.amountRaw, `components[${index}].amountRaw`),
    };
  });
}
