/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The withdrawal of a batch of exact components: whether it can run, its preparation for a signature, and what the
 * chain says about it afterwards.
 */
import type { Request, Router } from 'express';
import type { GatewayConfig } from '../config/env';
import type {
  TreasurySignerPolicyContext,
  TreasuryWorkflowClient,
} from '../core/treasuryWorkflowTypes';
import { GatewayError } from '../errors';
import { requireTreasuryCapability } from '../middleware/auth';
import { successResponse } from '../responses';
import type { TreasuryWriteGuards } from './treasuryGuards';
import {
  parseAudit,
  parseObject,
  parsePositiveInt,
  type TreasuryAuditPayload,
} from './treasuryRequest';

interface TreasuryExactSweepRouteOptions {
  config: GatewayConfig;
  treasuryWorkflowService: TreasuryWorkflowClient;
  guards: Pick<TreasuryWriteGuards, 'requireTreasuryExecuteMatch'>;
  authorizeSigner: (
    req: Request,
    actionClass: 'treasury_execute' | 'governance',
    actionDescription: string,
  ) => NonNullable<TreasurySignerPolicyContext['binding']>;
}

export function registerTreasuryExactSweepRoutes(
  router: Router,
  { config, treasuryWorkflowService, guards, authorizeSigner }: TreasuryExactSweepRouteOptions,
): void {
  router.get(
    '/treasury/sweep-batches/:batchId/execution-capability',
    requireTreasuryCapability('treasury:execute_match'),
    async (req, res, next) => {
      try {
        const batchId = parsePositiveInt(req.params.batchId, 'batchId');
        const available =
          (await treasuryWorkflowService.exactSweepAvailable?.(
            batchId,
            config,
            req.requestContext,
          )) ?? false;
        res.status(200).json(successResponse({ available }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/treasury/sweep-batches/:batchId/prepare-execution',
    ...guards.requireTreasuryExecuteMatch,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload & {
          emergencyAction?: unknown;
        };
        const { emergencyAction } = body;
        if (
          emergencyAction !== undefined &&
          emergencyAction !== 'approve' &&
          emergencyAction !== 'execute'
        ) {
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid emergency Treasury action');
        }
        if (
          emergencyAction &&
          !req.gatewayPrincipal?.operatorActionCapabilities.includes('governance:write')
        ) {
          throw new GatewayError(
            403,
            'FORBIDDEN',
            'Governance capability is required for emergency sweeps',
          );
        }
        const actionClass = emergencyAction ? 'governance' : 'treasury_execute';
        const binding = authorizeSigner(req, actionClass, 'Preparing exact Treasury sweep');
        if (!treasuryWorkflowService.prepareExactSweep) {
          throw new GatewayError(
            409,
            'CONFLICT',
            'Exact Treasury sweep preparation is unavailable',
          );
        }
        const result = await treasuryWorkflowService.prepareExactSweep(
          parsePositiveInt(req.params.batchId, 'batchId'),
          config,
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass,
              binding,
            },
            audit: parseAudit(body.audit, true),
          },
          ...(emergencyAction ? ([emergencyAction] as const) : []),
        );
        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/treasury/sweep-batches/:batchId/resolve-execution',
    ...guards.requireTreasuryExecuteMatch,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body');
        const { batchReference, approvalIntentHash } = body;
        if (typeof batchReference !== 'string' || !/^0x[0-9a-f]{64}$/i.test(batchReference)) {
          throw new GatewayError(400, 'VALIDATION_ERROR', 'A valid batch reference is required');
        }
        if (!treasuryWorkflowService.resolveExactSweep) {
          throw new GatewayError(
            503,
            'UPSTREAM_UNAVAILABLE',
            'Exact sweep recovery is unavailable',
          );
        }
        let approval;
        let binding;
        if (approvalIntentHash !== undefined) {
          if (
            typeof approvalIntentHash !== 'string' ||
            !/^0x[0-9a-f]{64}$/i.test(approvalIntentHash)
          ) {
            throw new GatewayError(
              400,
              'VALIDATION_ERROR',
              'Invalid emergency Treasury approval reference',
            );
          }
          binding = authorizeSigner(req, 'governance', 'Resolving emergency Treasury approval');
          approval = {
            intentHash: approvalIntentHash.toLowerCase(),
            signerWallet: binding.walletAddress,
          };
        }
        const result = await treasuryWorkflowService.resolveExactSweep(
          parsePositiveInt(req.params.batchId, 'batchId'),
          batchReference.toLowerCase(),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            ...(binding
              ? {
                  signerPolicy: {
                    required: true,
                    result: 'authorized',
                    actionClass: 'governance',
                    binding,
                  },
                }
              : {}),
            audit: {
              reason: 'Verify unresolved Treasury sweep against finalized chain state',
              ticketRef: batchReference,
            },
          },
          ...(approval ? ([approval] as const) : []),
        );
        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );
}
