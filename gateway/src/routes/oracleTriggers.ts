/** SPDX-License-Identifier: Apache-2.0 */
import type { Request, RequestHandler, Router } from 'express';
import type { OracleTriggerCommand, OracleTriggerOperator } from '../core/oracleTriggerOperations';
import {
  ORACLE_TRIGGER_STATUSES,
  type OracleTriggerAction,
  type OracleTriggerStatus,
} from '../core/oracleTriggerReview';
import { GatewayError } from '../errors';
import {
  requireMutationWriteAccess,
  requireOracleOperator,
  resolveGatewayActorKey,
} from '../middleware/auth';
import { requireRecentStepUp } from '../middleware/stepUp';
import { successResponse } from '../responses';
import type { OperationsRouterOptions } from './operations';
import { parsePageQuery } from './queryIntegers';
import { parseAudit, parseObject, parseRequiredString } from './treasuryRequest';

const TRADE_ID = /^\d{1,78}$/;

function parseTradeId(raw: unknown): string {
  if (typeof raw !== 'string' || !TRADE_ID.test(raw))
    throw new GatewayError(400, 'VALIDATION_ERROR', 'tradeId must be a whole number');
  return raw;
}

function parseTriggerId(raw: unknown): number {
  const id = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
  if (id < 1) throw new GatewayError(400, 'VALIDATION_ERROR', 'triggerId is invalid');
  return id;
}

function parseStatus(raw: unknown): OracleTriggerStatus | undefined {
  if (raw === undefined) return undefined;
  const status = ORACLE_TRIGGER_STATUSES.find((candidate) => candidate === raw);
  if (!status)
    throw new GatewayError(400, 'VALIDATION_ERROR', 'status is invalid', {
      allowed: ORACLE_TRIGGER_STATUSES,
    });
  return status;
}

function parseCommand(req: Request, action: OracleTriggerAction): OracleTriggerCommand {
  const principal = req.gatewayPrincipal;
  if (!principal) throw new GatewayError(401, 'AUTH_REQUIRED', 'Authentication is required');
  const body = parseObject(req.body, 'body');
  // Evidence supports a decision to move funds. Other actions only need a reason and a ticket.
  const { reason, ticketRef, evidenceReferences } = parseAudit(
    body.audit,
    action === 'approve' || action === 'redrive',
  );
  const actor = resolveGatewayActorKey(principal.session);
  const requestId = req.requestContext?.requestId || 'unknown';
  return {
    tradeId: parseTradeId(req.params.tradeId),
    triggerId: parseTriggerId(req.params.triggerId),
    action,
    actor,
    audit: {
      reason,
      ticketRef,
      evidenceReferences: evidenceReferences ?? [],
      decidedBy: action === 'redrive' ? parseRequiredString(body.decidedBy, 'decidedBy') : null,
    },
    requestId,
    auditEntry: {
      route: req.originalUrl,
      method: req.method,
      requestId,
      correlationId: req.requestContext?.correlationId ?? null,
      actionId: `${req.params.tradeId}:${req.params.triggerId}`,
      idempotencyKey: req.idempotencyState?.idempotencyKey ?? null,
      actorId: actor,
      actorUserId: principal.session.userId,
      actorWalletAddress: principal.session.walletAddress,
      actorRole: principal.session.role,
    },
  };
}

/** Mounted behind the existing /operations authentication and operator-read boundary. */
export function registerOracleTriggerRoutes(
  router: Router,
  options: OperationsRouterOptions,
  idempotency: RequestHandler,
): void {
  const operator = (): OracleTriggerOperator => {
    if (!options.oracleTriggerOperator)
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Oracle triggers are not configured');
    return options.oracleTriggerOperator;
  };
  const command = (action: OracleTriggerAction): RequestHandler[] => [
    requireMutationWriteAccess(),
    requireOracleOperator(options.config),
    requireRecentStepUp(options.config, { auditLogStore: options.auditLogStore }),
    idempotency,
    async (req, res, next) => {
      try {
        res.status(202).json(successResponse(await operator().act(parseCommand(req, action))));
      } catch (error) {
        next(error);
      }
    },
  ];

  router.get('/operations/oracle-triggers', async (req, res, next) => {
    try {
      const page = await operator().list({
        status: parseStatus(req.query.status),
        tradeId: req.query.tradeId === undefined ? undefined : parseTradeId(req.query.tradeId),
        ...parsePageQuery(req.query, 100),
      });
      res.status(200).json(successResponse(page));
    } catch (error) {
      next(error);
    }
  });

  router.get('/operations/oracle-triggers/:tradeId/:triggerId', async (req, res, next) => {
    try {
      const review = await operator().inspect(
        parseTradeId(req.params.tradeId),
        parseTriggerId(req.params.triggerId),
      );
      res.status(200).json(successResponse(review));
    } catch (error) {
      next(error);
    }
  });

  router.post('/operations/oracle-triggers/:tradeId/:triggerId/approve', ...command('approve'));
  router.post('/operations/oracle-triggers/:tradeId/:triggerId/reject', ...command('reject'));
  router.post('/operations/oracle-triggers/:tradeId/:triggerId/redrive', ...command('redrive'));
  router.post('/operations/oracle-triggers/:tradeId/:triggerId/record', ...command('record'));
}
