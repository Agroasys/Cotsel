/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { NextFunction, Request, Response, Router } from 'express';
import { GatewayConfig } from '../config/env';
import { AuthSessionClient } from '../core/authSessionClient';
import { TreasuryReadReader } from '../core/treasuryReadService';
import { TreasuryWorkflowClient } from '../core/treasuryWorkflowService';
import { GatewayError } from '../errors';
import {
  createAuthenticationMiddleware,
  requireAuthorizedSignerBinding,
  requireGatewayRole,
  requireSignerWalletAddress,
  requireTreasuryCapability,
} from '../middleware/auth';
import { successResponse } from '../responses';
import {
  parseAudit,
  parseLimit,
  parseObject,
  parseOffset,
  parseOptionalRecord,
  parseOptionalString,
  parsePositiveInt,
  parseRequiredString,
  parseSettlementScope,
  type TreasuryAuditPayload,
} from './treasuryRequest';
import { createTreasuryWriteGuards } from './treasuryGuards';
import { registerTreasuryOrderV2Routes } from './treasuryOrderV2';
import type { AuditLogStore } from '../core/auditLogStore';

export interface TreasuryRouterOptions {
  authSessionClient: AuthSessionClient;
  config: GatewayConfig;
  treasuryReadService: TreasuryReadReader;
  treasuryWorkflowService: TreasuryWorkflowClient;
  /** Records the step-up evidence of each privileged mutation (Cotsel#946). */
  auditLogStore?: AuditLogStore;
}

export function createTreasuryRouter(options: TreasuryRouterOptions): Router {
  const router = Router();
  const authenticate = createAuthenticationMiddleware(options.authSessionClient, options.config);

  router.use('/treasury', authenticate, requireGatewayRole('operator:read'));
  router.use('/treasury', requireTreasuryCapability('treasury:read'));

  router.get('/treasury', async (_req, res, next) => {
    try {
      const snapshot = await options.treasuryReadService.getTreasurySnapshot();
      res.status(200).json(successResponse(snapshot));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/accounting-periods', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.listAccountingPeriods({
        status:
          typeof req.query.status === 'string' && req.query.status.trim() !== ''
            ? req.query.status
            : undefined,
        limit: parseLimit(req.query.limit),
        offset: parseOffset(req.query.offset),
        requestContext: req.requestContext,
      });

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/accounting-periods/:periodId/rollforward', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getAccountingPeriodRollforward(
        parsePositiveInt(req.params.periodId, 'periodId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/accounting-periods/:periodId/close-packet', async (req, res, next) => {
    try {
      const format =
        typeof req.query.format === 'string' && req.query.format.trim() === 'markdown'
          ? 'markdown'
          : 'json';
      const result = await options.treasuryWorkflowService.getAccountingPeriodClosePacket(
        parsePositiveInt(req.params.periodId, 'periodId'),
        {
          format,
          scope: parseSettlementScope(req.query.scope),
          requestContext: req.requestContext,
        },
      );

      if (format === 'markdown') {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.status(200).send(result);
        return;
      }

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/sweep-batches', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.listSweepBatches({
        accountingPeriodId:
          req.query.accountingPeriodId === undefined
            ? undefined
            : parsePositiveInt(req.query.accountingPeriodId, 'accountingPeriodId'),
        status:
          typeof req.query.status === 'string' && req.query.status.trim() !== ''
            ? req.query.status
            : undefined,
        limit: parseLimit(req.query.limit),
        offset: parseOffset(req.query.offset),
        requestContext: req.requestContext,
      });

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/sweep-batches/:batchId', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getSweepBatch(
        parsePositiveInt(req.params.batchId, 'batchId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/sweep-batches/:batchId/trace', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getSweepBatchTrace(
        parsePositiveInt(req.params.batchId, 'batchId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/entries/accounting', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.listEntryAccounting({
        accountingState:
          typeof req.query.accountingState === 'string' && req.query.accountingState.trim() !== ''
            ? req.query.accountingState
            : undefined,
        accountingPeriodId:
          req.query.accountingPeriodId === undefined
            ? undefined
            : parsePositiveInt(req.query.accountingPeriodId, 'accountingPeriodId'),
        sweepBatchId:
          req.query.sweepBatchId === undefined
            ? undefined
            : parsePositiveInt(req.query.sweepBatchId, 'sweepBatchId'),
        tradeId:
          typeof req.query.tradeId === 'string' && req.query.tradeId.trim() !== ''
            ? req.query.tradeId
            : undefined,
        limit: parseLimit(req.query.limit),
        offset: parseOffset(req.query.offset),
        requestContext: req.requestContext,
      });

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/entries/:entryId/accounting', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getEntryAccounting(
        parsePositiveInt(req.params.entryId, 'entryId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  const guards = createTreasuryWriteGuards(options.config, options.auditLogStore);
  const {
    requireTreasuryPrepare,
    requireTreasuryApprove,
    requireTreasuryExecuteMatch,
    requireTreasuryClose,
  } = guards;
  const assertAuthorizedTreasurySigner = (
    req: Request,
    actionClass: 'treasury_approve' | 'treasury_execute' | 'treasury_close' | 'governance',
    actionDescription: string,
  ) => {
    if (!req.gatewayPrincipal) {
      throw new GatewayError(401, 'AUTH_REQUIRED', 'Authentication is required');
    }

    const signerWallet = requireSignerWalletAddress(
      typeof (req.body as Record<string, unknown> | undefined)?.signerWallet === 'string'
        ? ((req.body as Record<string, unknown>).signerWallet as string)
        : null,
    );

    return requireAuthorizedSignerBinding(
      req.gatewayPrincipal,
      options.config,
      actionClass,
      signerWallet,
      actionDescription,
    );
  };

  router.post('/treasury/accounting-periods', ...requireTreasuryPrepare, async (req, res, next) => {
    try {
      const body = parseObject(req.body, 'body') as TreasuryAuditPayload & Record<string, unknown>;
      const result = await options.treasuryWorkflowService.createAccountingPeriod(
        {
          periodKey: parseRequiredString(body.periodKey, 'periodKey'),
          startsAt: parseRequiredString(body.startsAt, 'startsAt'),
          endsAt: parseRequiredString(body.endsAt, 'endsAt'),
        },
        {
          requestContext: req.requestContext,
          route: req.originalUrl || req.path,
          method: req.method,
          sessionReference: req.gatewayPrincipal!.sessionReference,
          session: req.gatewayPrincipal!.session,
          signerPolicy: { required: false, result: 'not_required' },
          audit: parseAudit(body.audit),
        },
      );

      res.status(201).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/treasury/accounting-periods/:periodId/request-close',
    ...requireTreasuryPrepare,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.requestAccountingPeriodClose(
          parsePositiveInt(req.params.periodId, 'periodId'),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_close',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_close',
                'Requesting treasury accounting period close',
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
    [
      '/treasury/accounting-periods/:periodId/close',
      // One settlement version can close while the other cannot yet. The period itself stays open.
      '/treasury/accounting-periods/:periodId/scopes/:scope/close',
    ],
    ...requireTreasuryClose,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.closeAccountingPeriod(
          parsePositiveInt(req.params.periodId, 'periodId'),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_close',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_close',
                'Closing treasury accounting period',
              ),
            },
            audit: parseAudit(body.audit),
          },
          parseSettlementScope(req.params.scope),
        );

        res.status(200).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/treasury/sweep-batches', ...requireTreasuryPrepare, async (req, res, next) => {
    try {
      const body = parseObject(req.body, 'body') as TreasuryAuditPayload & Record<string, unknown>;
      const result = await options.treasuryWorkflowService.createSweepBatch(
        {
          batchKey: parseRequiredString(body.batchKey, 'batchKey'),
          accountingPeriodId: parsePositiveInt(body.accountingPeriodId, 'accountingPeriodId'),
          assetSymbol: parseRequiredString(body.assetSymbol, 'assetSymbol'),
          expectedTotalRaw: parseRequiredString(body.expectedTotalRaw, 'expectedTotalRaw'),
          payoutReceiverAddress: parseOptionalString(
            body.payoutReceiverAddress,
            'payoutReceiverAddress',
          ),
        },
        {
          requestContext: req.requestContext,
          route: req.originalUrl || req.path,
          method: req.method,
          sessionReference: req.gatewayPrincipal!.sessionReference,
          session: req.gatewayPrincipal!.session,
          signerPolicy: { required: false, result: 'not_required' },
          audit: parseAudit(body.audit),
        },
      );

      res.status(201).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/treasury/sweep-batches/:batchId/entries',
    ...requireTreasuryPrepare,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.addSweepBatchEntry(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            ledgerEntryId: parsePositiveInt(body.ledgerEntryId, 'ledgerEntryId'),
            entryAmountRaw: parseOptionalString(body.entryAmountRaw, 'entryAmountRaw'),
          },
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: { required: false, result: 'not_required' },
            audit: parseAudit(body.audit),
          },
        );

        res.status(201).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/treasury/sweep-batches/:batchId/request-approval',
    ...requireTreasuryPrepare,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.requestSweepBatchApproval(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_approve',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_approve',
                'Requesting treasury sweep batch approval',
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
    '/treasury/sweep-batches/:batchId/approve',
    ...requireTreasuryApprove,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.approveSweepBatch(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_approve',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_approve',
                'Approving treasury sweep batch',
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

  router.get(
    '/treasury/sweep-batches/:batchId/execution-capability',
    requireTreasuryCapability('treasury:execute_match'),
    async (req, res, next) => {
      try {
        const batchId = parsePositiveInt(req.params.batchId, 'batchId');
        const available =
          (await options.treasuryWorkflowService.exactSweepAvailable?.(
            batchId,
            options.config,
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
    ...requireTreasuryExecuteMatch,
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
        const binding = assertAuthorizedTreasurySigner(
          req,
          actionClass,
          'Preparing exact Treasury sweep',
        );
        if (!options.treasuryWorkflowService.prepareExactSweep) {
          throw new GatewayError(
            409,
            'CONFLICT',
            'Exact Treasury sweep preparation is unavailable',
          );
        }
        const result = await options.treasuryWorkflowService.prepareExactSweep(
          parsePositiveInt(req.params.batchId, 'batchId'),
          options.config,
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
    ...requireTreasuryExecuteMatch,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body');
        const { batchReference, approvalIntentHash } = body;
        if (typeof batchReference !== 'string' || !/^0x[0-9a-f]{64}$/i.test(batchReference)) {
          throw new GatewayError(400, 'VALIDATION_ERROR', 'A valid batch reference is required');
        }
        if (!options.treasuryWorkflowService.resolveExactSweep) {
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
          binding = assertAuthorizedTreasurySigner(
            req,
            'governance',
            'Resolving emergency Treasury approval',
          );
          approval = {
            intentHash: approvalIntentHash.toLowerCase(),
            signerWallet: binding.walletAddress,
          };
        }
        const result = await options.treasuryWorkflowService.resolveExactSweep(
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

  router.post(
    '/treasury/sweep-batches/:batchId/match-execution',
    ...requireTreasuryExecuteMatch,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.markSweepBatchExecuted(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            matchedSweepTxHash: parseRequiredString(body.matchedSweepTxHash, 'matchedSweepTxHash'),
          },
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_execute',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_execute',
                'Matching treasury sweep execution evidence',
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

  const recordExternalHandoff = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = parseObject(req.body, 'body') as TreasuryAuditPayload & Record<string, unknown>;
      const result = await options.treasuryWorkflowService.recordPartnerHandoff(
        parsePositiveInt(req.params.batchId, 'batchId'),
        {
          partnerName: parseRequiredString(body.partnerName, 'partnerName'),
          partnerReference: parseRequiredString(body.partnerReference, 'partnerReference'),
          handoffStatus: parseRequiredString(body.handoffStatus, 'handoffStatus'),
          evidenceReference: parseOptionalString(body.evidenceReference, 'evidenceReference'),
          metadata: parseOptionalRecord(body.metadata, 'metadata'),
        },
        {
          requestContext: req.requestContext,
          route: req.originalUrl || req.path,
          method: req.method,
          sessionReference: req.gatewayPrincipal!.sessionReference,
          session: req.gatewayPrincipal!.session,
          signerPolicy: {
            required: true,
            result: 'authorized',
            actionClass: 'treasury_execute',
            binding: assertAuthorizedTreasurySigner(
              req,
              'treasury_execute',
              'Recording treasury external handoff evidence',
            ),
          },
          audit: parseAudit(body.audit),
        },
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  };

  router.post(
    '/treasury/sweep-batches/:batchId/external-handoff',
    ...requireTreasuryExecuteMatch,
    recordExternalHandoff,
  );

  router.post(
    '/treasury/sweep-batches/:batchId/partner-handoff',
    ...requireTreasuryExecuteMatch,
    recordExternalHandoff,
  );

  router.post(
    '/treasury/sweep-batches/:batchId/close',
    ...requireTreasuryClose,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.closeSweepBatch(
          parsePositiveInt(req.params.batchId, 'batchId'),
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_close',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_close',
                'Closing treasury sweep batch',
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
    '/treasury/entries/:entryId/realizations',
    ...requireTreasuryClose,
    async (req, res, next) => {
      try {
        const body = parseObject(req.body, 'body') as TreasuryAuditPayload &
          Record<string, unknown>;
        const result = await options.treasuryWorkflowService.createEntryRealization(
          parsePositiveInt(req.params.entryId, 'entryId'),
          {
            accountingPeriodId: parsePositiveInt(body.accountingPeriodId, 'accountingPeriodId'),
            sweepBatchId:
              body.sweepBatchId === undefined || body.sweepBatchId === null
                ? undefined
                : parsePositiveInt(body.sweepBatchId, 'sweepBatchId'),
            partnerHandoffId:
              body.partnerHandoffId === undefined || body.partnerHandoffId === null
                ? undefined
                : parsePositiveInt(body.partnerHandoffId, 'partnerHandoffId'),
            note: parseOptionalString(body.note, 'note'),
          },
          {
            requestContext: req.requestContext,
            route: req.originalUrl || req.path,
            method: req.method,
            sessionReference: req.gatewayPrincipal!.sessionReference,
            session: req.gatewayPrincipal!.session,
            signerPolicy: {
              required: true,
              result: 'authorized',
              actionClass: 'treasury_close',
              binding: assertAuthorizedTreasurySigner(
                req,
                'treasury_close',
                'Creating treasury revenue realization',
              ),
            },
            audit: parseAudit(body.audit),
          },
        );

        res.status(201).json(successResponse(result));
      } catch (error) {
        next(error);
      }
    },
  );

  registerTreasuryOrderV2Routes(router, {
    treasuryWorkflowService: options.treasuryWorkflowService,
    guards,
    authorizeSigner: assertAuthorizedTreasurySigner,
  });

  return router;
}
