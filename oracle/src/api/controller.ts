import { parseSettlementFundedBinding, type SettlementFundedBinding } from '@agroasys/sdk';
import { Request, Response } from 'express';
import {
  HttpError,
  failure,
  sendInternalFailure,
  requireEnum,
  requireObject,
  requireString,
  timestamp,
} from '@agroasys/shared-http';
import { TriggerManager } from '../core/trigger-manager';
import { type OracleTriggerFinality, triggerFinality } from '../core/trigger-finality';
import { Logger } from '../utils/logger';
import {
  ApprovalRequest,
  ConfirmArrivalRequest,
  ConfirmInspectionAvailableRequest,
  ErrorResponse,
  FinalizeAfterInspectionAcceptanceRequest,
  FinalizeTradeRequest,
  OracleResponse,
  RejectRequest,
  ReleaseStage1Request,
} from '../types';
import { Trigger, TriggerStatus, TriggerType } from '../types/trigger';
import { listTriggers } from '../database/queries';
import { storedFailureMessage, ValidationError } from '../utils/errors';

type TriggerRequestBody = {
  tradeId?: string;
  requestId?: string;
  fundedBinding?: unknown;
};

type RedriveRequestBody = TriggerRequestBody & {
  triggerType?: TriggerType;
  expectedIdempotencyKey?: string;
};
type RouteParams = Record<string, string | string[]>;
type TriggerListQuery = {
  status?: string;
  tradeId?: string;
  limit?: string;
  offset?: string;
};

type TriggerExecutionResult = {
  idempotencyKey: string;
  actionKey?: string;
  status: string;
  txHash?: string;
  blockNumber?: number;
  idempotent: boolean;
  message: string;
  finality?: OracleTriggerFinality | null;
};

const ORACLE_TRIGGER_TYPES = Object.values(TriggerType);
const ORACLE_TRIGGER_STATUSES: readonly string[] = Object.values(TriggerStatus);

const ACCEPTED_EXECUTION_STATUSES = new Set<string>([
  TriggerStatus.SUBMITTED,
  TriggerStatus.CONFIRMED,
]);

function buildOracleExecutionResponse(result: TriggerExecutionResult): OracleResponse {
  return {
    success: ACCEPTED_EXECUTION_STATUSES.has(result.status),
    idempotencyKey: result.idempotencyKey,
    actionKey: result.actionKey,
    status: result.status,
    txHash: result.txHash,
    blockNumber: result.blockNumber,
    idempotent: result.idempotent,
    message: result.message,
    finality: result.finality ?? null,
    timestamp: timestamp(),
  };
}

function resolveExecutionStatusCode(result: TriggerExecutionResult): number {
  if (ACCEPTED_EXECUTION_STATUSES.has(result.status)) {
    return 200;
  }
  if (result.status === TriggerStatus.TERMINAL_FAILURE) {
    return 422;
  }
  if (result.status === TriggerStatus.EXHAUSTED_NEEDS_REDRIVE) {
    return 503;
  }
  if (result.status === TriggerStatus.REJECTED) {
    return 409;
  }
  return 202;
}

function sendOracleExecutionResult(
  res: Response<OracleResponse | ErrorResponse>,
  result: TriggerExecutionResult,
): void {
  res.status(resolveExecutionStatusCode(result)).json(buildOracleExecutionResponse(result));
}

/**
 * WP-10 I-06. Request and domain refusals keep their message. Anything else is
 * answered with a stable code and a correlation ID; the raw error is only logged.
 */
function sendOracleError(
  req: Pick<Request, 'headers' | 'path'>,
  res: Response,
  error: unknown,
): void {
  if (error instanceof HttpError) {
    res.status(error.statusCode).json(failure(error.code, error.message));
    return;
  }

  if (error instanceof ValidationError && error.callerSafe) {
    res.status(400).json(failure('ValidationError', error.message));
    return;
  }

  sendInternalFailure(req, res, error, {
    log: (correlationId, cause) =>
      Logger.error('Oracle request failed', {
        correlationId,
        route: req.path,
        errorName: cause instanceof Error ? cause.name : typeof cause,
        error: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

function parseTriggerBody(body: unknown): {
  tradeId: string;
  requestId: string;
  fundedBinding: SettlementFundedBinding;
} {
  const payload = requireObject(body, 'body') as unknown as TriggerRequestBody;
  let fundedBinding: SettlementFundedBinding;
  try {
    fundedBinding = parseSettlementFundedBinding(payload.fundedBinding);
  } catch {
    throw new ValidationError('A complete original funded binding is required');
  }

  return {
    tradeId: requireString(payload.tradeId, 'tradeId'),
    fundedBinding,
    requestId: requireString(payload.requestId, 'requestId'),
  };
}

function parseRedriveBody(body: unknown): {
  tradeId: string;
  requestId: string;
  triggerType: TriggerType;
  expectedIdempotencyKey?: string;
} {
  const payload = requireObject(body, 'body') as unknown as RedriveRequestBody;

  return {
    tradeId: requireString(payload.tradeId, 'tradeId'),
    requestId: requireString(payload.requestId, 'requestId'),
    triggerType: requireEnum(payload.triggerType, ORACLE_TRIGGER_TYPES, 'triggerType'),
    ...(payload.expectedIdempotencyKey !== undefined && {
      expectedIdempotencyKey: requireString(
        payload.expectedIdempotencyKey,
        'expectedIdempotencyKey',
      ),
    }),
  };
}

function parseApprovalBody(body: unknown): { idempotencyKey: string; actor: string } {
  const payload = requireObject(body, 'body') as unknown as ApprovalRequest;

  return {
    idempotencyKey: requireString(payload.idempotencyKey, 'idempotencyKey'),
    actor: requireString(payload.actor, 'actor'),
  };
}

function parseTriggerListQuery(query: TriggerListQuery): {
  status?: TriggerStatus;
  tradeId?: string;
  limit: number;
  offset: number;
} {
  const limit =
    query.limit === undefined
      ? 100
      : /^\d+$/.test(query.limit)
        ? Number.parseInt(query.limit, 10)
        : Number.NaN;

  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new HttpError(400, 'BadRequest', 'limit must be between 1 and 200');
  }

  if (query.offset !== undefined && !/^\d{1,6}$/.test(query.offset)) {
    throw new HttpError(400, 'BadRequest', 'offset must be a non-negative integer');
  }

  if (query.status !== undefined && !ORACLE_TRIGGER_STATUSES.includes(query.status)) {
    throw new HttpError(400, 'BadRequest', 'status is invalid');
  }

  return {
    status: query.status as TriggerStatus | undefined,
    tradeId: query.tradeId?.trim() || undefined,
    limit,
    offset: Number(query.offset ?? 0),
  };
}

function serializeTrigger(trigger: Trigger) {
  return {
    id: trigger.id,
    actionKey: trigger.action_key,
    requestId: trigger.request_id,
    idempotencyKey: trigger.idempotency_key,
    tradeId: trigger.trade_id,
    triggerType: trigger.trigger_type,
    attemptCount: trigger.attempt_count,
    status: trigger.status,
    txHash: trigger.tx_hash,
    blockNumber: trigger.block_number ? Number(trigger.block_number) : null,
    confirmationStage: trigger.confirmation_stage,
    confirmationStageAt: trigger.confirmation_stage_at?.toISOString() ?? null,
    finality: triggerFinality(trigger),
    indexerConfirmed: trigger.indexer_confirmed,
    indexerConfirmedAt: trigger.indexer_confirmed_at?.toISOString() ?? null,
    indexerEventId: trigger.indexer_event_id,
    lastError: trigger.last_error ? storedFailureMessage(trigger.error_type) : null,
    errorType: trigger.error_type,
    onChainVerified: trigger.on_chain_verified,
    onChainVerifiedAt: trigger.on_chain_verified_at?.toISOString() ?? null,
    createdAt: trigger.created_at.toISOString(),
    submittedAt: trigger.submitted_at?.toISOString() ?? null,
    confirmedAt: trigger.confirmed_at?.toISOString() ?? null,
    updatedAt: trigger.updated_at.toISOString(),
    approvedBy: trigger.approved_by,
    approvedAt: trigger.approved_at?.toISOString() ?? null,
    rejectedBy: trigger.rejected_by,
    rejectedAt: trigger.rejected_at?.toISOString() ?? null,
    rejectionReason: trigger.rejection_reason ?? null,
    dispatchStartedAt: trigger.dispatch_started_at?.toISOString() ?? null,
    fundedBinding: trigger.funded_binding ?? null,
  };
}

function parseRejectBody(body: unknown): {
  idempotencyKey: string;
  actor: string;
  reason?: string;
} {
  const payload = requireObject(body, 'body') as unknown as RejectRequest;

  return {
    idempotencyKey: requireString(payload.idempotencyKey, 'idempotencyKey'),
    actor: requireString(payload.actor, 'actor'),
    reason: payload.reason === undefined ? undefined : requireString(payload.reason, 'reason'),
  };
}

export class OracleController {
  constructor(private triggerManager: TriggerManager) {}

  async listTriggers(
    req: Request<RouteParams, unknown, unknown, TriggerListQuery>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const query = parseTriggerListQuery(req.query);
      const triggers = await listTriggers(query);
      res.status(200).json({
        success: true,
        data: {
          items: triggers.map(serializeTrigger),
          generatedAt: timestamp(),
        },
        timestamp: timestamp(),
      } as unknown as OracleResponse);
    } catch (error: unknown) {
      Logger.error('Controller error in listTriggers', error);
      sendOracleError(req, res, error);
    }
  }

  async releaseStage1(
    req: Request<RouteParams, unknown, ReleaseStage1Request>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const { tradeId, requestId, fundedBinding } = parseTriggerBody(req.body);
      const result = await this.triggerManager.executeTrigger({
        tradeId,
        requestId,
        fundedBinding,
        triggerType: TriggerType.RELEASE_STAGE_1,
        requestHash: req.hmacSignature,
      });

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in releaseStage1', error);
      sendOracleError(req, res, error);
    }
  }

  async confirmArrival(
    req: Request<RouteParams, unknown, ConfirmArrivalRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const { tradeId, requestId, fundedBinding } = parseTriggerBody(req.body);
      const result = await this.triggerManager.executeTrigger({
        tradeId,
        requestId,
        fundedBinding,
        triggerType: TriggerType.CONFIRM_ARRIVAL,
        requestHash: req.hmacSignature,
      });

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in confirmArrival', error);
      sendOracleError(req, res, error);
    }
  }

  async confirmInspectionAvailableStandard(
    req: Request<RouteParams, unknown, ConfirmInspectionAvailableRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    await this.executeInspectionTrigger(
      req,
      res,
      TriggerType.CONFIRM_INSPECTION_AVAILABLE_STANDARD,
      'confirmInspectionAvailableStandard',
    );
  }

  async confirmInspectionAvailablePackagedLocal(
    req: Request<RouteParams, unknown, ConfirmInspectionAvailableRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    await this.executeInspectionTrigger(
      req,
      res,
      TriggerType.CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL,
      'confirmInspectionAvailablePackagedLocal',
    );
  }

  async finalizeAfterInspectionAcceptance(
    _req: Request<RouteParams, unknown, FinalizeAfterInspectionAcceptanceRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    res.status(410).json({
      success: false,
      error: 'BUYER_AUTHORIZATION_REQUIRED',
      message:
        'Submit buyer-signed inspection acceptance through the gateway gasless user-action route.',
      timestamp: new Date().toISOString(),
    });
  }

  async finalizeTrade(
    req: Request<RouteParams, unknown, FinalizeTradeRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const { tradeId, requestId, fundedBinding } = parseTriggerBody(req.body);
      const result = await this.triggerManager.executeTrigger({
        tradeId,
        requestId,
        fundedBinding,
        triggerType: TriggerType.FINALIZE_TRADE,
        requestHash: req.hmacSignature,
      });

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in finalizeTrade', error);
      sendOracleError(req, res, error);
    }
  }

  private async executeInspectionTrigger(
    req: Request<RouteParams, unknown, ConfirmInspectionAvailableRequest>,
    res: Response<OracleResponse | ErrorResponse>,
    triggerType:
      | TriggerType.CONFIRM_INSPECTION_AVAILABLE_STANDARD
      | TriggerType.CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL,
    operation: string,
  ): Promise<void> {
    try {
      const { tradeId, requestId, fundedBinding } = parseTriggerBody(req.body);
      const result = await this.triggerManager.executeTrigger({
        tradeId,
        requestId,
        fundedBinding,
        triggerType,
        requestHash: req.hmacSignature,
      });

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error(`Controller error in ${operation}`, error);
      sendOracleError(req, res, error);
    }
  }

  async redriveTrigger(
    req: Request<
      RouteParams,
      unknown,
      { tradeId: string; triggerType: TriggerType; requestId: string }
    >,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const reviewed = parseRedriveBody(req.body);
      Logger.info('Re-drive request received', reviewed);

      const result = await this.triggerManager.executeTrigger({
        ...reviewed,
        requestHash: req.hmacSignature,
        isRedrive: true,
      });

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in redriveTrigger', error);
      sendOracleError(req, res, error);
    }
  }

  async approveTrigger(
    req: Request<RouteParams, unknown, ApprovalRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const { idempotencyKey, actor } = parseApprovalBody(req.body);
      const result = await this.triggerManager.resumeAfterApproval(idempotencyKey, actor);

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in approveTrigger', error);
      sendOracleError(req, res, error);
    }
  }

  async rejectTrigger(
    req: Request<RouteParams, unknown, RejectRequest>,
    res: Response<OracleResponse | ErrorResponse>,
  ): Promise<void> {
    try {
      const { idempotencyKey, actor, reason } = parseRejectBody(req.body);
      const result = await this.triggerManager.rejectPendingTrigger(idempotencyKey, actor, reason);

      sendOracleExecutionResult(res, result);
    } catch (error: unknown) {
      Logger.error('Controller error in rejectTrigger', error);
      sendOracleError(req, res, error);
    }
  }
}
