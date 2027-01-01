/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import { Logger } from '../logging/logger';
import type { AuditLogEntry, AuditLogStore } from './auditLogStore';
import type { OracleSettlementProgressionService } from './oracleSettlementProgressionService';
import {
  type OracleTriggerAction,
  type OracleTriggerReview,
  type OracleTriggerReviewSources,
  type OracleTriggerRow,
  type OracleTriggerStatus,
  type OracleTriggerView,
  ORACLE_TRIGGER_STATUSES,
  parseOracleTrigger,
  reviewOracleTrigger,
  type ReviewedTrigger,
  TRADE_HISTORY_LIMIT,
} from './oracleTriggerReview';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

export interface OracleTriggerListQuery {
  status?: OracleTriggerStatus;
  tradeId?: string;
  limit: number;
  offset: number;
}

export interface OracleTriggerPage {
  items: OracleTriggerView[];
  pagination: { limit: number; offset: number; hasMore: boolean };
}

export interface OracleTriggerCommand {
  tradeId: string;
  triggerId: number;
  action: OracleTriggerAction;
  actor: string;
  audit: {
    reason: string;
    ticketRef: string;
    evidenceReferences: string[];
    /** The on-call engineer who decided on a re-drive. */
    decidedBy: string | null;
  };
  requestId: string;
  auditEntry: Omit<AuditLogEntry, 'eventType' | 'status' | 'metadata'>;
}

/** `unknown` means the Oracle may still act. Read the trigger again; never send it again. */
export type OracleTriggerOutcome = 'submitted' | 'rejected' | 'exhausted' | 'failed' | 'unknown';

export interface OracleTriggerCommandResult {
  action: OracleTriggerAction;
  outcome: OracleTriggerOutcome;
  trigger: OracleTriggerView | null;
  /** False when a transaction was sent but the handoff could not be updated. */
  handoffRecorded: boolean | null;
}

export interface OracleTriggerOperator {
  list(query: OracleTriggerListQuery): Promise<OracleTriggerPage>;
  inspect(tradeId: string, triggerId: number): Promise<OracleTriggerReview>;
  act(command: OracleTriggerCommand): Promise<OracleTriggerCommandResult>;
}

const OUTCOME_BY_STATUS: Partial<Record<OracleTriggerStatus, OracleTriggerOutcome>> = {
  SUBMITTED: 'submitted',
  CONFIRMED: 'submitted',
  REJECTED: 'rejected',
  EXHAUSTED_NEEDS_REDRIVE: 'exhausted',
  TERMINAL_FAILURE: 'failed',
};

type OracleReply = Record<string, unknown> & { status: OracleTriggerStatus };

/** The Oracle checks two witnesses, sends, and waits for the receipt. It stays below the 60 s of the Dash. */
const SEND_TIMEOUT_MS = 45_000;

function knownStatus(value: unknown): value is OracleTriggerStatus {
  return ORACLE_TRIGGER_STATUSES.includes(value as OracleTriggerStatus);
}

const alreadyDecided = (action: OracleTriggerAction, triggerStatus?: OracleTriggerStatus) =>
  new GatewayError(409, 'CONFLICT', 'Another request already decided this trigger', {
    action,
    triggerStatus,
  });

export class OracleTriggerOperations implements OracleTriggerOperator {
  constructor(
    private readonly orchestrator: Pick<DownstreamServiceOrchestrator, 'fetch'>,
    private readonly sources: OracleTriggerReviewSources & {
      progression: Pick<
        OracleSettlementProgressionService,
        'resolveExecution' | 'recordOracleOutcome'
      >;
    },
    private readonly auditLogStore: AuditLogStore,
  ) {}

  async list({ limit, offset, ...filter }: OracleTriggerListQuery): Promise<OracleTriggerPage> {
    const rows = await this.readTriggers({ ...filter, limit: limit + 1, offset });
    return {
      items: rows.slice(0, limit).map(({ view }) => view),
      pagination: { limit, offset, hasMore: rows.length > limit },
    };
  }

  async inspect(tradeId: string, triggerId: number): Promise<OracleTriggerReview> {
    return (await this.review(tradeId, triggerId)).review;
  }

  async act(command: OracleTriggerCommand): Promise<OracleTriggerCommandResult> {
    const reviewed = await this.review(command.tradeId, command.triggerId);
    try {
      this.requireAllowed(command.action, reviewed.review);
    } catch (error) {
      await this.auditOutcome(command, 'refused', { checks: reviewed.review.checks });
      throw error;
    }
    // Nothing is sent unless the intent is on record first.
    await this.audit(command, 'requested', { checks: reviewed.review.checks });
    if (command.action === 'record') return this.record(command, reviewed);

    let reply: OracleReply | null;
    try {
      reply = await this.send(command, reviewed.row);
    } catch (error) {
      await this.auditOutcome(command, 'refused', {});
      throw error;
    }

    const after = await this.readBack(reviewed.row, reply);
    if (this.decidedByAnother(command, reviewed.row, reply, after)) {
      await this.auditOutcome(command, 'refused', { resultingTriggerId: after?.view.id ?? null });
      throw alreadyDecided(command.action, after?.view.status ?? reply?.status);
    }
    const status = reply?.status ?? after?.view.status;
    const outcome = (status && OUTCOME_BY_STATUS[status]) ?? 'unknown';
    const stillWaiting = !reply && after?.view.id === reviewed.row.view.id;
    const result: OracleTriggerCommandResult = {
      action: command.action,
      // Without a reply, an unchanged trigger proves nothing: the Oracle may not have started yet.
      outcome: stillWaiting && status === reviewed.row.view.status ? 'unknown' : outcome,
      trigger: after?.view ?? null,
      handoffRecorded: null,
    };
    if (result.outcome === 'submitted' && command.action !== 'reject') {
      result.handoffRecorded = await this.recordHandoff(command, reviewed.execution, reply, after);
    }
    await this.auditOutcome(command, result.outcome, {
      oracleStatus: status ?? null,
      resultingTriggerId: after?.view.id ?? null,
      transactionHash: after?.view.txHash ?? null,
      handoffRecorded: result.handoffRecorded,
    });
    return result;
  }

  /** Repairs a handoff whose update was lost after the Oracle had sent the transaction. */
  private async record(
    command: OracleTriggerCommand,
    { row, execution }: ReviewedTrigger,
  ): Promise<OracleTriggerCommandResult> {
    // One request ID for each trigger, so two operators cannot record it twice.
    const requestId = `oracle-trigger-${row.view.id}`;
    const recorded = await this.recordHandoff({ ...command, requestId }, execution, null, row);
    await this.auditOutcome(command, recorded ? 'recorded' : 'failed', {
      transactionHash: row.view.txHash,
      handoffRecorded: recorded,
    });
    return {
      action: 'record',
      outcome: 'submitted',
      trigger: row.view,
      handoffRecorded: recorded,
    };
  }

  /** The Oracle answers a late decision with the result of the first one. */
  private decidedByAnother(
    { action, actor, requestId }: OracleTriggerCommand,
    before: OracleTriggerRow,
    reply: OracleReply | null,
    after: OracleTriggerRow | null,
  ): boolean {
    if (reply?.idempotent === true) return true;
    if (!after) return false;
    if (action === 'redrive') {
      // The Oracle stores the request ID of a re-drive on the trigger that it creates.
      return !reply && after.view.id !== before.view.id && after.view.requestId !== requestId;
    }
    const { approvedBy, rejectedBy } = after.view;
    const [own, opposite] =
      action === 'approve' ? [approvedBy, rejectedBy] : [rejectedBy, approvedBy];
    return opposite !== null || (own !== null && own !== actor);
  }

  private async review(tradeId: string, triggerId: number): Promise<ReviewedTrigger> {
    const history = await this.readTriggers({ tradeId, limit: TRADE_HISTORY_LIMIT, offset: 0 });
    const row = history.find(({ view }) => view.id === triggerId);
    if (!row) {
      throw new GatewayError(404, 'NOT_FOUND', 'Oracle trigger not found', { tradeId, triggerId });
    }
    return reviewOracleTrigger(row, history, this.sources);
  }

  private requireAllowed(action: OracleTriggerAction, review: OracleTriggerReview): void {
    if (review.allowedActions.includes(action)) return;
    const failed = review.checks.filter(({ state }) => state !== 'passed');
    const details = {
      sent: false,
      action,
      triggerStatus: review.trigger.status,
      checks: failed,
    };
    if (failed.length > 0 && failed.every(({ state }) => state === 'unavailable')) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'A required check is unavailable, so nothing was sent',
        details,
      );
    }
    throw new GatewayError(409, 'CONFLICT', `This trigger does not allow ${action}`, details);
  }

  /** Sends once. Returns null when the result is not known; throws only when nothing was done. */
  private async send(
    { action, actor, audit, requestId }: OracleTriggerCommand,
    { view, idempotencyKey }: OracleTriggerRow,
  ): Promise<OracleReply | null> {
    let status: number;
    let body: Record<string, unknown>;
    try {
      const response = await this.orchestrator.fetch('oracle', {
        method: 'POST',
        path: `/api/oracle/${action}`,
        body:
          action === 'redrive'
            ? {
                tradeId: view.tradeId,
                triggerType: view.triggerType,
                requestId,
                expectedIdempotencyKey: idempotencyKey,
              }
            : {
                idempotencyKey,
                actor,
                ...(action === 'reject' && { reason: audit.reason }),
              },
        readOnly: false,
        retryBudget: 0,
        timeoutMs: SEND_TIMEOUT_MS,
        authenticated: true,
        operation: `oracle:trigger:${action}`,
        requestContext: { requestId, correlationId: requestId },
      });
      status = response.status;
      body = ((await response.json()) ?? {}) as Record<string, unknown>;
    } catch {
      return null;
    }

    const expected = action === 'reject' ? body.status === 'REJECTED' : body.status !== 'REJECTED';
    if (knownStatus(body.status) && expected) return body as OracleReply;
    if (knownStatus(body.status)) throw alreadyDecided(action, body.status);
    if (status === 400 || status === 409) {
      throw new GatewayError(409, 'CONFLICT', 'The Oracle refused this action', {
        sent: false,
        action,
        reason: typeof body.message === 'string' ? body.message.slice(0, 300) : null,
      });
    }
    if (status === 503 && body.error === 'NotStarted') {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The Oracle could not check this trade, so nothing was sent. Try again later',
        { sent: false, action },
      );
    }
    if (status === 401 || status === 403 || status === 429) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The Oracle did not accept the request, so nothing was sent',
        { sent: false, action, upstreamStatus: status },
      );
    }
    return null;
  }

  /** Finds the trigger this command left behind. A re-drive creates a new one. */
  private async readBack(
    before: OracleTriggerRow,
    reply: OracleReply | null,
  ): Promise<OracleTriggerRow | null> {
    try {
      const rows = await this.readTriggers({
        tradeId: before.view.tradeId,
        limit: TRADE_HISTORY_LIMIT,
        offset: 0,
      });
      const byKey = rows.find((row) => row.idempotencyKey === reply?.idempotencyKey);
      if (byKey) return byKey;
      return (
        rows
          .filter(({ view }) => view.actionKey === before.view.actionKey)
          .sort((left, right) => right.view.id - left.view.id)[0] ?? null
      );
    } catch {
      return null;
    }
  }

  private async recordHandoff(
    command: OracleTriggerCommand,
    execution: ReviewedTrigger['execution'],
    reply: OracleReply | null,
    after: OracleTriggerRow | null,
  ): Promise<boolean> {
    if (!execution) return false;
    const observed = reply ?? {
      status: after?.view.status,
      txHash: after?.view.txHash,
      blockNumber: after?.view.blockNumber,
      actionKey: after?.view.actionKey,
      idempotencyKey: after?.idempotencyKey,
    };
    try {
      await this.sources.progression.recordOracleOutcome(
        execution.handoff,
        execution.target,
        observed,
        command.requestId,
        200,
      );
      return true;
    } catch (error) {
      Logger.error('Oracle trigger outcome was not recorded on its handoff', {
        requestId: command.requestId,
        handoffId: execution.handoff.handoffId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async readTriggers(query: {
    status?: string;
    tradeId?: string;
    limit: number;
    offset: number;
  }): Promise<OracleTriggerRow[]> {
    try {
      const response = await this.orchestrator.fetch('oracle', {
        method: 'GET',
        path: '/api/oracle/triggers',
        query,
        readOnly: true,
        authenticated: true,
        operation: 'oracle:triggers',
      });
      if (!response.ok) throw new Error('Owner unavailable');
      const body = (await response.json()) as { data?: { items?: unknown } };
      if (!Array.isArray(body.data?.items)) throw new Error('Invalid owner response');
      return body.data.items.map(parseOracleTrigger);
    } catch {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Oracle triggers are unavailable');
    }
  }

  private audit(
    { action, tradeId, triggerId, audit, auditEntry }: OracleTriggerCommand,
    status: string,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    return this.auditLogStore.append({
      ...auditEntry,
      eventType: `oracle.trigger.${action}`,
      status,
      metadata: { tradeId, triggerId, ...audit, ...evidence },
    });
  }

  /** The Oracle has already answered, so a failed write must not look like a failed command. */
  private async auditOutcome(
    command: OracleTriggerCommand,
    status: string,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.audit(command, status, evidence);
    } catch (error) {
      Logger.error('Oracle trigger outcome audit was not stored', {
        requestId: command.requestId,
        action: command.action,
        status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
