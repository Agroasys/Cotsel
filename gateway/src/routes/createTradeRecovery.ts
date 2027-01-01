/** SPDX-License-Identifier: Apache-2.0 */
import type { RequestHandler, Router } from 'express';
import type { CreateTradeCommandObservation } from '../core/createTradeCommandReads';
import { GatewayError } from '../errors';
import {
  requireMutationWriteAccess,
  requireOperatorActionCapability,
  resolveGatewayActorKey,
} from '../middleware/auth';
import { requireRecentStepUp } from '../middleware/stepUp';
import { successResponse } from '../responses';
import type { OperationsRouterOptions } from './operations';
import { parsePageQuery } from './queryIntegers';

function commandId(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  ) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'A command UUID is required');
  }
  return raw;
}

function unresolvedOnly(raw: unknown): boolean {
  if (raw !== undefined && raw !== 'true' && raw !== 'false') {
    throw new GatewayError(400, 'VALIDATION_ERROR', "Query parameter 'unresolved' is invalid");
  }
  return raw === 'true';
}

function commandStatus(record: CreateTradeCommandObservation | null) {
  if (!record) return null;
  const {
    commandId,
    handoffId,
    requestId,
    state,
    generation,
    attempts,
    transactionHash,
    outcomeStatus,
    currentOutcomeHash,
    currentOutcomeFailure,
    failureCode,
    updatedAt,
  } = record;
  return {
    redriveEligible: record.redriveEligible === true,
    commandId,
    handoffId,
    requestId,
    state,
    generation,
    attempts,
    transactionHash,
    outcomeStatus,
    currentOutcomeHash,
    currentOutcomeFailure,
    failureCode,
    updatedAt,
  };
}

export function registerCreateTradeRecoveryRoutes(
  router: Router,
  options: OperationsRouterOptions,
  idempotency: RequestHandler,
): void {
  const runtime = () => {
    const value = options.gaslessSettlementService?.createTradeCommands;
    if (!value)
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Create-trade recovery is not configured',
      );
    return value;
  };
  router.get('/operations/create-trade-commands', async (req, res, next) => {
    try {
      const { limit, offset } = parsePageQuery(req.query);
      const records = await runtime().list({
        unresolvedOnly: unresolvedOnly(req.query.unresolved),
        limit: limit + 1,
        offset,
      });
      res.status(200).json(
        successResponse({
          items: records.slice(0, limit).map(commandStatus),
          pagination: { limit, offset, hasMore: records.length > limit },
          generatedAt: new Date().toISOString(),
        }),
      );
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/create-trade-commands/:commandId', async (req, res, next) => {
    try {
      const record = await runtime().inspect(commandId(req.params.commandId));
      if (!record) throw new GatewayError(404, 'NOT_FOUND', 'Create-trade command not found');
      res.status(200).json(successResponse(commandStatus(record)));
    } catch (error) {
      next(error);
    }
  });
  router.post(
    '/operations/create-trade-commands/:commandId/redrive',
    requireMutationWriteAccess(),
    requireOperatorActionCapability('operations:replay'),
    requireRecentStepUp(options.config, { auditLogStore: options.auditLogStore }),
    idempotency,
    async (req, res, next) => {
      try {
        const body: unknown = req.body;
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          Object.keys(body).sort().join(',') !== 'evidenceReference,generation,reason'
        ) {
          throw new GatewayError(
            400,
            'VALIDATION_ERROR',
            'Redrive requires generation, reason and evidenceReference only',
          );
        }
        const input = body as Record<string, unknown>;
        if (
          typeof input.generation !== 'string' ||
          !/^(0|[1-9][0-9]{0,18})$/.test(input.generation) ||
          BigInt(input.generation) > 9223372036854775807n ||
          typeof input.reason !== 'string' ||
          typeof input.evidenceReference !== 'string'
        ) {
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Redrive evidence is invalid');
        }
        const record = await runtime().redrive({
          commandId: commandId(req.params.commandId),
          generation: input.generation,
          reason: input.reason,
          evidenceReference: input.evidenceReference,
          actor: resolveGatewayActorKey(req.gatewayPrincipal!.session),
        });
        res.status(202).json(successResponse(commandStatus(record)));
      } catch (error) {
        next(error);
      }
    },
  );
}
