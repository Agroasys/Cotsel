/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { AuditLogStore } from './auditLogStore';
import type { AuthSession, SignerActionClass, SignerAuthorization } from './authSessionClient';
import { GatewayError } from '../errors';
import type { RequestContext } from '../middleware/requestContext';
import {
  resolveGatewayActorKey,
  resolveTreasuryCapabilities,
  type AuthorizedSignerBinding,
} from '../middleware/auth';
import type { Pool } from 'pg';
import { readExactTreasuryExecutionEvidence } from './treasuryPreparationEvidence';
import type { GatewayConfig } from '../config/gatewayConfig';
import { buildExactTreasurySweep } from './treasuryExactSweep';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

interface TreasuryEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

export interface TreasuryWorkflowAuditInput {
  reason: string;
  ticketRef: string;
  evidenceReferences?: string[];
  metadata?: Record<string, unknown>;
}

export interface TreasuryWorkflowReader {
  listAccountingPeriods(query: {
    status?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown>;
  listSweepBatches(query: {
    accountingPeriodId?: number;
    status?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown>;
  listEntryAccounting(query: {
    accountingState?: string;
    accountingPeriodId?: number;
    sweepBatchId?: number;
    tradeId?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown>;
  getSweepBatch(
    batchId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown>;
  getEntryAccounting(
    entryId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown>;
  getAccountingPeriodRollforward(
    periodId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown>;
  getAccountingPeriodClosePacket(
    periodId: number,
    query: {
      format?: 'json' | 'markdown';
      requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
    },
  ): Promise<unknown>;
  getSweepBatchTrace(
    batchId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown>;
}

export type TreasuryWorkflowMutationContext = {
  requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  route: string;
  method: string;
  sessionReference: string;
  session: AuthSession;
  signerPolicy?: TreasurySignerPolicyContext;
  audit: TreasuryWorkflowAuditInput;
};

export interface TreasurySignerPolicyContext {
  required: boolean;
  result: 'authorized' | 'not_required';
  actionClass?: SignerActionClass;
  binding?: SignerAuthorization | AuthorizedSignerBinding;
}

export interface TreasuryWorkflowClient extends TreasuryWorkflowReader {
  createAccountingPeriod(
    input: {
      periodKey: string;
      startsAt: string;
      endsAt: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  requestAccountingPeriodClose(
    periodId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  closeAccountingPeriod(
    periodId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  createSweepBatch(
    input: {
      batchKey: string;
      accountingPeriodId: number;
      assetSymbol: string;
      expectedTotalRaw: string;
      payoutReceiverAddress?: string | null;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  addSweepBatchEntry(
    batchId: number,
    input: {
      ledgerEntryId: number;
      entryAmountRaw?: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  requestSweepBatchApproval(
    batchId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  approveSweepBatch(batchId: number, context: TreasuryWorkflowMutationContext): Promise<unknown>;
  prepareExactSweep?(
    batchId: number,
    config: GatewayConfig,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  markSweepBatchExecuted(
    batchId: number,
    input: {
      matchedSweepTxHash: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  recordPartnerHandoff(
    batchId: number,
    input: {
      partnerName: string;
      partnerReference: string;
      handoffStatus: string;
      evidenceReference?: string | null;
      metadata?: Record<string, unknown>;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  closeSweepBatch(batchId: number, context: TreasuryWorkflowMutationContext): Promise<unknown>;
  createEntryRealization(
    entryId: number,
    input: {
      accountingPeriodId: number;
      sweepBatchId?: number | null;
      partnerHandoffId?: number | null;
      note?: string | null;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
}

function describeActor(session: AuthSession): string {
  return session.userId;
}

function isAuthorizedSignerBinding(
  binding: SignerAuthorization | AuthorizedSignerBinding | undefined,
): binding is AuthorizedSignerBinding {
  return Boolean(binding && 'policy' in binding);
}

function breakGlassEvidence(session: AuthSession) {
  return {
    active: session.breakGlass?.active ?? false,
    reason: session.breakGlass?.reason ?? null,
    expiresAt: session.breakGlass?.expiresAt ?? null,
    reviewedAt: session.breakGlass?.reviewedAt ?? null,
    reviewedBy: session.breakGlass?.reviewedBy ?? null,
    reviewStatus: session.breakGlass?.reviewStatus ?? null,
  };
}

function assertRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', message);
  }

  return value as Record<string, unknown>;
}

async function parseTreasuryResponse<T>(response: Response, fallbackMessage: string): Promise<T> {
  const text = await response.text();
  let payload: TreasuryEnvelope<T> | null = null;

  if (text.trim()) {
    try {
      payload = JSON.parse(text) as TreasuryEnvelope<T>;
    } catch {
      payload = null;
    }
  }

  if (response.status === 404) {
    throw new GatewayError(404, 'NOT_FOUND', fallbackMessage);
  }

  if (response.status === 409) {
    throw new GatewayError(409, 'CONFLICT', fallbackMessage, {
      upstream: 'treasury',
    });
  }

  if (response.status >= 400) {
    throw new GatewayError(
      response.status === 400 ? 400 : 502,
      response.status === 400 ? 'VALIDATION_ERROR' : 'UPSTREAM_UNAVAILABLE',
      fallbackMessage,
      {
        upstream: 'treasury',
        upstreamStatus: response.status,
      },
    );
  }

  if (!payload?.success) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', fallbackMessage, { upstream: 'treasury' });
  }

  if (!Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', fallbackMessage, {
      upstream: 'treasury',
      reason: 'invalid_payload',
    });
  }

  return payload.data as T;
}

export class TreasuryWorkflowService implements TreasuryWorkflowClient {
  constructor(
    private readonly orchestrator: DownstreamServiceOrchestrator,
    private readonly auditLogStore: AuditLogStore,
    private readonly exactSweepEvidence?: { pool: Pool; config: GatewayConfig },
  ) {}

  async listAccountingPeriods(query: {
    status?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown> {
    const { requestContext, ...queryParams } = query;
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: '/api/treasury/v1/accounting-periods',
      query: queryParams,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:listAccountingPeriods',
    });

    return parseTreasuryResponse(response, 'Failed to list treasury accounting periods');
  }

  async listSweepBatches(query: {
    accountingPeriodId?: number;
    status?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown> {
    const { requestContext, ...queryParams } = query;
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: '/api/treasury/v1/sweep-batches',
      query: queryParams,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:listSweepBatches',
    });

    return parseTreasuryResponse(response, 'Failed to list treasury sweep batches');
  }

  async listEntryAccounting(query: {
    accountingState?: string;
    accountingPeriodId?: number;
    sweepBatchId?: number;
    tradeId?: string;
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown> {
    const { requestContext, ...queryParams } = query;
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: '/api/treasury/v1/entries/accounting',
      query: queryParams,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:listEntryAccounting',
    });

    return parseTreasuryResponse(response, 'Failed to list treasury entry accounting state');
  }

  async getSweepBatch(
    batchId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/sweep-batches/${batchId}`,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:getSweepBatch',
    });

    return parseTreasuryResponse(response, 'Failed to read treasury sweep batch');
  }

  async getEntryAccounting(
    entryId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/entries/${entryId}/accounting`,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:getEntryAccounting',
    });

    return parseTreasuryResponse(response, 'Failed to read treasury entry accounting state');
  }

  async getAccountingPeriodRollforward(
    periodId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/accounting-periods/${periodId}/rollforward`,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:getAccountingPeriodRollforward',
    });

    return parseTreasuryResponse(
      response,
      'Failed to build treasury accounting period rollforward',
    );
  }

  async getAccountingPeriodClosePacket(
    periodId: number,
    query: {
      format?: 'json' | 'markdown';
      requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
    },
  ): Promise<unknown> {
    const { requestContext, ...queryParams } = query;
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/accounting-periods/${periodId}/close-packet`,
      query: queryParams,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:getAccountingPeriodClosePacket',
    });

    if (query.format === 'markdown') {
      if (response.status >= 400) {
        await parseTreasuryResponse(
          response,
          'Failed to build treasury accounting period close packet',
        );
      }
      return response.text();
    }

    return parseTreasuryResponse(
      response,
      'Failed to build treasury accounting period close packet',
    );
  }

  async getSweepBatchTrace(
    batchId: number,
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: `/api/treasury/v1/sweep-batches/${batchId}/trace`,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:getSweepBatchTrace',
    });

    return parseTreasuryResponse(response, 'Failed to build treasury sweep batch trace');
  }

  async createAccountingPeriod(
    input: {
      periodKey: string;
      startsAt: string;
      endsAt: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      '/api/treasury/v1/internal/accounting-periods',
      'treasury.accounting_period.created',
      {
        ...input,
        createdBy: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async requestAccountingPeriodClose(
    periodId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/accounting-periods/${periodId}/request-close`,
      'treasury.accounting_period.pending_close',
      {
        actor: describeActor(context.session),
        closeReason: context.audit.reason,
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async closeAccountingPeriod(
    periodId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/accounting-periods/${periodId}/close`,
      'treasury.accounting_period.closed',
      {
        actor: describeActor(context.session),
        closeReason: context.audit.reason,
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async createSweepBatch(
    input: {
      batchKey: string;
      accountingPeriodId: number;
      assetSymbol: string;
      expectedTotalRaw: string;
      payoutReceiverAddress?: string | null;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      '/api/treasury/v1/internal/sweep-batches',
      'treasury.sweep_batch.created',
      {
        ...input,
        createdBy: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async addSweepBatchEntry(
    batchId: number,
    input: {
      ledgerEntryId: number;
      entryAmountRaw?: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/entries`,
      'treasury.sweep_batch.entry_added',
      {
        ...input,
        allocatedBy: describeActor(context.session),
      },
      context,
    );
  }

  async requestSweepBatchApproval(
    batchId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/request-approval`,
      'treasury.sweep_batch.approval_requested',
      {
        actor: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async approveSweepBatch(
    batchId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/approve`,
      'treasury.sweep_batch.approved',
      {
        actor: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async prepareExactSweep(
    batchId: number,
    config: GatewayConfig,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'POST',
      path: `/api/treasury/v1/internal/sweep-batches/${batchId}/authorize-exact-execution`,
      body: { actor: describeActor(context.session) },
      readOnly: false,
      authenticated: true,
      requestContext: context.requestContext,
      operation: 'treasury:authorizeExactExecution',
    });
    const authorization = assertRecord(
      await parseTreasuryResponse(response, 'Failed to authorize Treasury sweep'),
      'Invalid Treasury sweep authorization response',
    );
    const { simulationBlockNumber, ...prepared } = await buildExactTreasurySweep(
      config,
      batchId,
      authorization,
      context,
    );
    await this.auditLogStore.append({
      eventType: 'treasury.sweep_batch.execution_prepared',
      route: context.route,
      method: context.method,
      requestId: context.requestContext?.requestId ?? 'unknown',
      correlationId: context.requestContext?.correlationId,
      actionId: prepared.batchReference,
      actorId: resolveGatewayActorKey(context.session),
      actorUserId: context.session.userId,
      actorWalletAddress: prepared.txRequest.from.toLowerCase(),
      actorRole: context.session.role,
      status: 'success',
      metadata: {
        ticketRef: context.audit.ticketRef,
        reason: context.audit.reason,
        evidenceReferences: context.audit.evidenceReferences ?? [],
        signerBindingId: context.signerPolicy?.binding?.bindingId,
        preparation: { ...prepared, simulationBlockNumber },
      },
    });
    return prepared;
  }

  async markSweepBatchExecuted(
    batchId: number,
    input: {
      matchedSweepTxHash: string;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    const exactPreparation = this.exactSweepEvidence
      ? await readExactTreasuryExecutionEvidence(
          this.exactSweepEvidence.pool,
          this.exactSweepEvidence.config,
          input.matchedSweepTxHash,
        )
      : undefined;
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/match-execution`,
      'treasury.sweep_batch.execution_matched',
      {
        ...input,
        ...(exactPreparation ? { exactPreparation } : {}),
        actor: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async recordPartnerHandoff(
    batchId: number,
    input: {
      partnerName: string;
      partnerReference: string;
      handoffStatus: string;
      evidenceReference?: string | null;
      metadata?: Record<string, unknown>;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/external-handoff`,
      'treasury.sweep_batch.external_handoff_recorded',
      {
        ...input,
        metadata: {
          ...this.buildTreasuryMetadata(context),
          ...(input.metadata ?? {}),
        },
      },
      context,
    );
  }

  async closeSweepBatch(
    batchId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/close`,
      'treasury.sweep_batch.closed',
      {
        actor: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async createEntryRealization(
    entryId: number,
    input: {
      accountingPeriodId: number;
      sweepBatchId?: number | null;
      partnerHandoffId?: number | null;
      note?: string | null;
    },
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/entries/${entryId}/realizations`,
      'treasury.entry.realized',
      {
        ...input,
        actor: describeActor(context.session),
        metadata: this.buildTreasuryMetadata(context),
      },
      context,
    );
  }

  private buildTreasuryMetadata(context: TreasuryWorkflowMutationContext): Record<string, unknown> {
    const effectiveTreasuryCapabilities = resolveTreasuryCapabilities(context.session);
    const signerPolicy = context.signerPolicy ?? {
      required: false,
      result: 'not_required' as const,
    };
    const authorizedBinding = isAuthorizedSignerBinding(signerPolicy.binding)
      ? signerPolicy.binding
      : null;
    const breakGlass = breakGlassEvidence(context.session);
    return {
      gatewayActorKey: resolveGatewayActorKey(context.session),
      gatewayUserId: context.session.userId,
      gatewayWalletAddress: context.session.walletAddress,
      gatewayRole: context.session.role,
      gatewayTreasuryCapabilitiesRaw: context.session.capabilities ?? null,
      gatewayTreasuryCapabilitiesEffective: effectiveTreasuryCapabilities,
      requestId: context.requestContext?.requestId ?? null,
      correlationId: context.requestContext?.correlationId ?? null,
      signerPolicyRequired: signerPolicy.required,
      signerPolicyResult: signerPolicy.result,
      signerPolicyActionClass: signerPolicy.actionClass ?? null,
      signerPolicyEnvironment:
        authorizedBinding?.policy.environment ?? signerPolicy.binding?.environment ?? null,
      signerPolicyReason: authorizedBinding?.policy.reason ?? null,
      signerBindingId: signerPolicy.binding?.bindingId ?? null,
      signerBindingEnvironment: signerPolicy.binding?.environment ?? null,
      signerBindingWallet: signerPolicy.binding?.walletAddress ?? null,
      signerActualWallet: signerPolicy.binding?.walletAddress ?? null,
      operatorSessionReference: context.sessionReference,
      operatorAccountId: context.session.accountId ?? null,
      operatorUserId: context.session.userId,
      operatorWalletAddress: context.session.walletAddress ?? null,
      breakGlassActive: breakGlass.active,
      breakGlassReason: breakGlass.reason,
      breakGlassExpiresAt: breakGlass.expiresAt,
      breakGlassReviewedAt: breakGlass.reviewedAt,
      breakGlassReviewedBy: breakGlass.reviewedBy,
      breakGlassReviewStatus: breakGlass.reviewStatus,
      auditReason: context.audit.reason,
      auditTicketRef: context.audit.ticketRef,
      auditEvidenceReferences: context.audit.evidenceReferences ?? [],
      ...(context.audit.metadata ?? {}),
    };
  }

  private async mutate(
    path: string,
    eventType: string,
    body: Record<string, unknown>,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    const response = await this.orchestrator.fetch('treasury', {
      method: 'POST',
      path,
      body,
      readOnly: false,
      authenticated: true,
      requestContext: context.requestContext,
      operation: eventType,
    });

    const data = await parseTreasuryResponse<unknown>(
      response,
      `Failed treasury operation ${eventType}`,
    );
    const dataRecord = assertRecord(
      data,
      `Treasury operation ${eventType} returned an invalid data payload`,
    );
    const complianceMetadata = this.buildTreasuryMetadata(context);

    await this.auditLogStore.append({
      eventType,
      route: context.route,
      method: context.method,
      requestId: context.requestContext?.requestId ?? 'unknown',
      correlationId: context.requestContext?.correlationId ?? null,
      actorId: resolveGatewayActorKey(context.session),
      actorUserId: context.session.userId,
      actorWalletAddress: context.session.walletAddress,
      actorRole: context.session.role,
      status: 'success',
      metadata: assertRecord(
        {
          treasuryPath: path,
          ticketRef: context.audit.ticketRef,
          reason: context.audit.reason,
          evidenceReferences: context.audit.evidenceReferences ?? [],
          correlationId: context.requestContext?.correlationId ?? null,
          gatewayTreasuryCapabilitiesRaw: complianceMetadata.gatewayTreasuryCapabilitiesRaw,
          gatewayTreasuryCapabilitiesEffective:
            complianceMetadata.gatewayTreasuryCapabilitiesEffective,
          signerPolicyRequired: complianceMetadata.signerPolicyRequired,
          signerPolicyResult: complianceMetadata.signerPolicyResult,
          signerPolicyActionClass: complianceMetadata.signerPolicyActionClass,
          signerPolicyEnvironment: complianceMetadata.signerPolicyEnvironment,
          signerPolicyReason: complianceMetadata.signerPolicyReason,
          signerBindingId: complianceMetadata.signerBindingId,
          signerBindingEnvironment: complianceMetadata.signerBindingEnvironment,
          signerBindingWallet: complianceMetadata.signerBindingWallet,
          signerActualWallet: complianceMetadata.signerActualWallet,
          operatorSessionReference: complianceMetadata.operatorSessionReference,
          operatorAccountId: complianceMetadata.operatorAccountId,
          operatorUserId: complianceMetadata.operatorUserId,
          operatorWalletAddress: complianceMetadata.operatorWalletAddress,
          breakGlassActive: complianceMetadata.breakGlassActive,
          breakGlassReason: complianceMetadata.breakGlassReason,
          breakGlassExpiresAt: complianceMetadata.breakGlassExpiresAt,
          breakGlassReviewedAt: complianceMetadata.breakGlassReviewedAt,
          breakGlassReviewedBy: complianceMetadata.breakGlassReviewedBy,
          breakGlassReviewStatus: complianceMetadata.breakGlassReviewStatus,
          signerPolicy: context.signerPolicy ?? { required: false, result: 'not_required' },
          result: dataRecord,
        },
        'Failed to build treasury audit payload',
      ),
    });

    return dataRecord;
  }
}
