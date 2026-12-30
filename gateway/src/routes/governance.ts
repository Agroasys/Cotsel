/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { registerProposalReviews } from './proposalReviews';
import { registerApprovalHistory } from './approvalHistory';
import { Router } from 'express';
import type { ContainmentEvidenceService } from '../core/containmentEvidence';
import { GatewayConfig } from '../config/env';
import { AuthSessionClient } from '../core/authSessionClient';
import {
  createAuthenticationMiddleware,
  requireGatewayRole,
  requireMutationWriteAccess,
  requireOperatorActionCapability,
} from '../middleware/auth';
import { successResponse } from '../responses';
import type { GovernanceMutationPreflightReader } from '../core/governanceStatusTypes';
import { GovernanceMutationService } from '../core/governanceMutationService';
import {
  GOVERNANCE_ACTION_CATEGORIES,
  GOVERNANCE_ACTION_STATUSES,
  GovernanceActionStore,
} from '../core/governanceStore';
import { IdempotencyStore } from '../core/idempotencyStore';
import { GatewayError } from '../errors';
import { registerGovernanceDirectSignRoutes } from './governanceDirectSignMutations';
import { requireRecentStepUp } from '../middleware/stepUp';
import type { AuditLogStore } from '../core/auditLogStore';
import type { FreezeReviewStore } from '../core/freezeReviewStore';
import type { ClearanceEpisodeReader } from '../core/governanceClearanceReview';
import type { RegistryProtectionService } from '../core/governanceRegistryProtection';

export interface GovernanceRouterOptions {
  simulateApproval?: import('../core/governanceStatusFactory').ApprovalSimulation;
  freezeReviewStore?: FreezeReviewStore;
  registryProtection?: RegistryProtectionService;
  readClearanceEpisode?: ClearanceEpisodeReader;
  authSessionClient: AuthSessionClient;
  config: GatewayConfig;
  governanceStatusService: GovernanceMutationPreflightReader;
  governanceActionStore: GovernanceActionStore;
  governanceMutationService: GovernanceMutationService;
  idempotencyStore: IdempotencyStore;
  /** Records the step-up evidence of each privileged mutation (Cotsel#946). */
  auditLogStore?: AuditLogStore;
  /** Verifies contained trades' signed evidence before a trade unpause (Cotsel#951). */
  containmentEvidence?: ContainmentEvidenceService;
}

function optionalEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} is invalid`);
  }
  return raw as T;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'limit must be an integer');
  }
  const limit = Number.parseInt(raw, 10);
  if (limit < 1 || limit > 100) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'limit must be between 1 and 100');
  }
  return limit;
}

export function createGovernanceRouter(options: GovernanceRouterOptions): Router {
  const router = Router();
  const authenticate = createAuthenticationMiddleware(options.authSessionClient, options.config);

  registerProposalReviews(router, authenticate, options);
  registerApprovalHistory(router, authenticate, options);

  // Protocol state and active proposals are read live from chain. The immutable
  // action log is served separately from the access-log feed (`/access-logs`).
  router.get(
    '/governance/status',
    authenticate,
    requireGatewayRole('operator:read'),
    async (_req, res, next) => {
      try {
        const status = await options.governanceStatusService.getGovernanceStatus();
        res.status(200).json(successResponse(status));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/governance/actions',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const category = optionalEnum(req.query.category, GOVERNANCE_ACTION_CATEGORIES, 'category');
        const status = optionalEnum(req.query.status, GOVERNANCE_ACTION_STATUSES, 'status');
        const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
        const result = await options.governanceActionStore.list({
          category,
          status,
          limit: parseLimit(req.query.limit),
          cursor,
        });
        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/governance/actions/:actionId',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const actionId = typeof req.params.actionId === 'string' ? req.params.actionId : '';
        const action = actionId ? await options.governanceActionStore.get(actionId) : null;
        if (!action) {
          throw new GatewayError(404, 'NOT_FOUND', 'Governance action not found');
        }
        res.status(200).json(successResponse(action));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get(
    '/governance/freeze-requests/:requestId',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        if (!options.containmentEvidence || !options.freezeReviewStore)
          throw new GatewayError(
            503,
            'UPSTREAM_UNAVAILABLE',
            'Freeze request review is not configured',
          );
        const id = typeof req.params.requestId === 'string' ? req.params.requestId : '';
        const request = await options.containmentEvidence.freezeRequest(id);
        const statuses = await options.freezeReviewStore.statuses([id]);
        res.status(200).json(successResponse({ request, ...statuses[id] }));
      } catch (error) {
        next(error);
      }
    },
  );

  const mutationRouter = Router();
  mutationRouter.use(
    '/governance',
    authenticate,
    requireMutationWriteAccess(),
    requireOperatorActionCapability('governance:write'),
    requireRecentStepUp(options.config, { auditLogStore: options.auditLogStore }),
  );
  registerGovernanceDirectSignRoutes(mutationRouter, options.idempotencyStore, {
    authSessionClient: options.authSessionClient,
    config: options.config,
    governanceReader: options.governanceStatusService,
    mutationService: options.governanceMutationService,
    containmentEvidence: options.containmentEvidence,
    freezeReviewStore: options.freezeReviewStore,
    registryProtection: options.registryProtection,
    readClearanceEpisode: options.readClearanceEpisode,
  });
  router.use(mutationRouter);

  return router;
}
