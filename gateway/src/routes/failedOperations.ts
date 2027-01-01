/** SPDX-License-Identifier: Apache-2.0 */
import type { Request, RequestHandler, Router } from 'express';
import type {
  FailedOperationRecord,
  FailedOperationState,
  FailedOperationStore,
} from '../core/failedOperationStore';
import type { FailedOperationReplaySpec } from '../core/errorHandlerWorkflow';
import { GatewayError } from '../errors';
import { requireMutationWriteAccess, requireOperatorActionCapability } from '../middleware/auth';
import { requireRecentStepUp } from '../middleware/stepUp';
import { successResponse } from '../responses';
import type { OperationsRouterOptions } from './operations';
import { parsePageQuery } from './queryIntegers';

const FAILED_OPERATION_STATES: readonly FailedOperationState[] = [
  'open',
  'replayed',
  'replay_failed',
];
const FAILED_OPERATION_ID = /^[a-z0-9-]{1,64}$/i;

function parseFailureState(raw: unknown): FailedOperationState | undefined {
  if (raw === undefined) return undefined;
  const state = FAILED_OPERATION_STATES.find((candidate) => candidate === raw);
  if (!state) {
    throw new GatewayError(400, 'VALIDATION_ERROR', "Query parameter 'failureState' is invalid", {
      allowed: FAILED_OPERATION_STATES,
    });
  }
  return state;
}

function parseReplayEligible(raw: unknown): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'true' && raw !== 'false') {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      "Query parameter 'replayEligible' must be true or false",
    );
  }
  return raw === 'true';
}

function parseHandoffId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 200) {
    throw new GatewayError(400, 'VALIDATION_ERROR', "Query parameter 'handoffId' is invalid");
  }
  return raw.trim();
}

function requireStore(options: OperationsRouterOptions): FailedOperationStore {
  if (!options.failedOperationStore) {
    throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Failed-operation queue is not configured');
  }
  return options.failedOperationStore;
}

async function requireRecord(
  options: OperationsRouterOptions,
  rawId: unknown,
): Promise<FailedOperationRecord> {
  if (typeof rawId !== 'string' || !FAILED_OPERATION_ID.test(rawId)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'Path parameter failedOperationId is invalid');
  }
  const record = await requireStore(options).get(rawId);
  if (!record) {
    throw new GatewayError(404, 'NOT_FOUND', 'Failed operation not found', {
      failedOperationId: rawId,
    });
  }
  return record;
}

function requireReplayable(record: FailedOperationRecord, req: Request): void {
  const { failedOperationId, replayEligible, failureState } = record;
  if (!replayEligible || failureState !== 'open') {
    throw new GatewayError(409, 'CONFLICT', 'Failed operation is not replayable', {
      failedOperationId,
      replayEligible,
      failureState,
    });
  }
  // The saved intent carries its author's rights; the replaying operator must hold them now.
  if (
    record.operationType.startsWith('compliance.') &&
    !req.gatewayPrincipal?.operatorActionCapabilities.includes('compliance:write')
  ) {
    throw new GatewayError(
      403,
      'FORBIDDEN',
      "Operator capability 'compliance:write' is required to replay a compliance operation",
    );
  }
}

type ComplianceReplaySpec = Exclude<
  FailedOperationReplaySpec,
  { type: 'settlement.callback_delivery' }
>;

/** What a replay repeats. The reason text, evidence, subject and provider reference stay private. */
function complianceIntentView(spec: ComplianceReplaySpec) {
  const decision = spec.type === 'compliance.create_decision' ? spec.payload : null;
  const control = spec.type === 'compliance.create_decision' ? null : spec.payload;
  return {
    decisionType: decision?.decisionType ?? null,
    result: decision?.result ?? null,
    reasonCode: spec.payload.reasonCode,
    // An operator can enter a date without a time. The API returns one format.
    overrideWindowEndsAt: decision?.overrideWindowEndsAt
      ? new Date(decision.overrideWindowEndsAt).toISOString()
      : null,
    decisionId: control?.decisionId ?? null,
  };
}

/** The stored row also holds a principal snapshot, payload and private URLs. None leave here. */
function failedOperationView(record: FailedOperationRecord) {
  const replaySpec = record.metadata.replaySpec as FailedOperationReplaySpec | undefined;
  const callback = replaySpec?.type === 'settlement.callback_delivery' ? replaySpec : null;
  const compliance = replaySpec?.type.startsWith('compliance.')
    ? (replaySpec as ComplianceReplaySpec)
    : null;
  return {
    failedOperationId: record.failedOperationId,
    operationType: record.operationType,
    targetService: record.targetService,
    handoffId: callback?.handoffId ?? null,
    deliveryId: callback?.deliveryId ?? null,
    tradeId: compliance?.payload.tradeId ?? null,
    complianceIntent: compliance && complianceIntentView(compliance),
    requestId: record.requestId,
    correlationId: record.correlationId,
    failureState: record.failureState,
    replayEligible: record.replayEligible,
    retryCount: record.retryCount,
    errorClass: record.terminalErrorClass,
    errorCode: record.terminalErrorCode,
    firstFailedAt: record.firstFailedAt,
    lastFailedAt: record.lastFailedAt,
    lastReplayedAt: record.lastReplayedAt,
  };
}

/** Mounted behind the existing /operations authentication and operator-read boundary. */
export function registerFailedOperationRoutes(
  router: Router,
  options: OperationsRouterOptions,
  idempotency: RequestHandler,
): void {
  router.get('/operations/failed-operations', async (req, res, next) => {
    try {
      const { limit, offset } = parsePageQuery(req.query);
      const records = await requireStore(options).list({
        failureState: parseFailureState(req.query.failureState),
        replayEligible: parseReplayEligible(req.query.replayEligible),
        handoffId: parseHandoffId(req.query.handoffId),
        page: { limit: limit + 1, offset },
      });
      res.status(200).json(
        successResponse({
          items: records.slice(0, limit).map(failedOperationView),
          pagination: { limit, offset, hasMore: records.length > limit },
          generatedAt: new Date().toISOString(),
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  router.get('/operations/failed-operations/:failedOperationId', async (req, res, next) => {
    try {
      const record = await requireRecord(options, req.params.failedOperationId);
      res.status(200).json(successResponse(failedOperationView(record)));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/operations/failed-operations/:failedOperationId/replay',
    requireMutationWriteAccess(),
    requireOperatorActionCapability('operations:replay'),
    requireRecentStepUp(options.config, { auditLogStore: options.auditLogStore }),
    idempotency,
    async (req, res, next) => {
      try {
        if (!options.failedOperationReplayer) {
          throw new GatewayError(
            503,
            'UPSTREAM_UNAVAILABLE',
            'Failed-operation replay is not configured',
          );
        }
        const record = await requireRecord(options, req.params.failedOperationId);
        requireReplayable(record, req);
        const replayed = await options.failedOperationReplayer.replay(record.failedOperationId);
        res.status(202).json(successResponse(failedOperationView(replayed)));
      } catch (error) {
        next(error);
      }
    },
  );
}
