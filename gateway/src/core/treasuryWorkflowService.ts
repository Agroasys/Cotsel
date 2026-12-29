/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { AuditLogStore } from './auditLogStore';
import type { AuthSession, SignerActionClass, SignerAuthorization } from './authSessionClient';
import { GatewayError } from '../errors';
import type { RequestContext } from '../middleware/requestContext';
import { resolveGatewayActorKey, type AuthorizedSignerBinding } from '../middleware/auth';
import type { Pool } from 'pg';
import { HELD_ORDER_EXECUTION, type OrderExecutionGate } from '@agroasys/sdk';
import {
  readExactSweepResolution,
  readExactTreasuryExecutionEvidence,
  type EmergencyApprovalResolution,
} from './treasuryPreparationEvidence';
import type { GatewayConfig } from '../config/gatewayConfig';
import {
  buildExactTreasurySweep,
  exactTreasurySweepAvailable,
  type EmergencySweepAction,
} from './treasuryExactSweep';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

import {
  assertRecord,
  buildTreasuryMetadata,
  parseTreasuryResponse,
} from './treasuryWorkflowSupport';

export interface TreasuryWorkflowAuditInput {
  reason: string;
  ticketRef: string;
  evidenceReferences?: string[];
  metadata?: Record<string, unknown>;
}

type SettlementScope = 'V1' | 'V2';

/** Treasury checks the action, finding and components against its own books and the chain. */
interface OrderV2ResolutionInput {
  action: string;
  finding?: string;
  components?: Array<{ componentType: string; amountRaw: string }>;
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
      scope?: SettlementScope;
      requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
    },
  ): Promise<unknown>;
  listOrderV2Exceptions(query: {
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown>;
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
    scope?: SettlementScope,
  ): Promise<unknown>;
  proposeOrderV2Resolution(
    feeEventId: number,
    input: OrderV2ResolutionInput,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown>;
  decideOrderV2Resolution(
    resolutionId: number,
    decision: 'APPROVED' | 'REJECTED',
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
  voidSweepBatch(batchId: number, context: TreasuryWorkflowMutationContext): Promise<unknown>;
  exactSweepAvailable?(
    batchId: number,
    config: GatewayConfig,
    requestContext?: RequestContext,
  ): Promise<boolean>;
  prepareExactSweep?(
    batchId: number,
    config: GatewayConfig,
    context: TreasuryWorkflowMutationContext,
    emergencyAction?: EmergencySweepAction,
  ): Promise<unknown>;
  resolveExactSweep?(
    batchId: number,
    batchReference: string,
    context: TreasuryWorkflowMutationContext,
    approval?: EmergencyApprovalResolution,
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

export class TreasuryWorkflowService implements TreasuryWorkflowClient {
  constructor(
    private readonly orchestrator: DownstreamServiceOrchestrator,
    private readonly auditLogStore: AuditLogStore,
    private readonly exactSweepEvidence?: { pool: Pool; config: GatewayConfig },
    /** No setting can open it. */
    private readonly orderV2Gate: OrderExecutionGate = HELD_ORDER_EXECUTION,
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

  async listOrderV2Exceptions(query: {
    limit: number;
    offset: number;
    requestContext?: Pick<RequestContext, 'requestId' | 'correlationId'>;
  }): Promise<unknown> {
    const { requestContext, ...queryParams } = query;
    const response = await this.orchestrator.fetch('treasury', {
      method: 'GET',
      path: '/api/treasury/v1/order-v2/exceptions',
      query: queryParams,
      readOnly: true,
      authenticated: true,
      requestContext,
      operation: 'treasury:listOrderV2Exceptions',
    });

    return parseTreasuryResponse(response, 'Failed to list order escrow V2 exceptions');
  }

  async getAccountingPeriodClosePacket(
    periodId: number,
    query: {
      format?: 'json' | 'markdown';
      scope?: SettlementScope;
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
        metadata: buildTreasuryMetadata(context),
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
        metadata: buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async closeAccountingPeriod(
    periodId: number,
    context: TreasuryWorkflowMutationContext,
    scope?: SettlementScope,
  ): Promise<unknown> {
    const period = `/api/treasury/v1/internal/accounting-periods/${periodId}`;
    return this.mutate(
      scope ? `${period}/scopes/${scope}/close` : `${period}/close`,
      scope ? 'treasury.accounting_period_scope.closed' : 'treasury.accounting_period.closed',
      {
        actor: describeActor(context.session),
        closeReason: context.audit.reason,
        metadata: buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async proposeOrderV2Resolution(
    feeEventId: number,
    input: OrderV2ResolutionInput,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/order-v2/fee-events/${feeEventId}/resolutions`,
      'treasury.order_v2_resolution.proposed',
      {
        ...input,
        reason: context.audit.reason,
        evidenceReference: (context.audit.evidenceReferences ?? []).join(', '),
        actor: describeActor(context.session),
      },
      context,
    );
  }

  async decideOrderV2Resolution(
    resolutionId: number,
    decision: 'APPROVED' | 'REJECTED',
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/order-v2/resolutions/${resolutionId}/decision`,
      `treasury.order_v2_resolution.${decision.toLowerCase()}`,
      { decision, note: context.audit.reason, actor: describeActor(context.session) },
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
        metadata: buildTreasuryMetadata(context),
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
        metadata: buildTreasuryMetadata(context),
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
        metadata: buildTreasuryMetadata(context),
      },
      context,
    );
  }

  async voidSweepBatch(
    batchId: number,
    context: TreasuryWorkflowMutationContext,
  ): Promise<unknown> {
    return this.mutate(
      `/api/treasury/v1/internal/sweep-batches/${batchId}/void`,
      'treasury.sweep_batch.voided',
      {
        actor: describeActor(context.session),
        reason: context.audit.reason,
        evidenceReference: (context.audit.evidenceReferences ?? []).join(', '),
      },
      context,
    );
  }

  /** The fees of a batch come from one escrow, and only that escrow can pay them out. */
  async exactSweepAvailable(
    batchId: number,
    config: GatewayConfig,
    requestContext?: RequestContext,
  ): Promise<boolean> {
    const detail = assertRecord(
      await this.getSweepBatch(batchId, requestContext),
      'Invalid Treasury sweep batch response',
    );
    const entries = Array.isArray(detail.entries) ? detail.entries : [];
    const holdsOrderFees = entries.some(({ trade_id }) => /^0x[0-9a-f]{64}$/.test(trade_id));
    if (!holdsOrderFees) return exactTreasurySweepAvailable(config);
    return config.orderEscrowV2Address
      ? exactTreasurySweepAvailable(config, config.orderEscrowV2Address, this.orderV2Gate)
      : false;
  }

  async prepareExactSweep(
    batchId: number,
    config: GatewayConfig,
    context: TreasuryWorkflowMutationContext,
    emergencyAction?: EmergencySweepAction,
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
      emergencyAction,
      this.orderV2Gate,
    );
    await this.auditLogStore.append({
      eventType:
        emergencyAction === 'approve'
          ? 'treasury.sweep_batch.emergency_approval_prepared'
          : 'treasury.sweep_batch.execution_prepared',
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

  async resolveExactSweep(
    batchId: number,
    batchReference: string,
    context: TreasuryWorkflowMutationContext,
    approval?: EmergencyApprovalResolution,
  ) {
    if (!this.exactSweepEvidence) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Exact sweep recovery is unavailable');
    }
    const { pool, config } = this.exactSweepEvidence;
    const result = await readExactSweepResolution(pool, config, batchId, batchReference, approval);
    await this.auditLogStore.append({
      eventType: 'treasury.sweep_batch.execution_resolution_checked',
      route: context.route,
      method: context.method,
      requestId: context.requestContext?.requestId ?? 'unknown',
      correlationId: context.requestContext?.correlationId,
      actionId: batchReference,
      actorId: resolveGatewayActorKey(context.session),
      actorUserId: context.session.userId,
      actorWalletAddress: context.signerPolicy?.binding?.walletAddress.toLowerCase(),
      actorRole: context.session.role,
      status: 'success',
      metadata: {
        batchId,
        chainId: config.chainId,
        ...(approval
          ? {
              approvalIntentHash: approval.intentHash,
              signerBindingId: context.signerPolicy?.binding?.bindingId,
              signerActionClass: context.signerPolicy?.actionClass,
            }
          : {}),
        ...result,
      },
    });
    return result;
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
        metadata: buildTreasuryMetadata(context),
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
          ...buildTreasuryMetadata(context),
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
        metadata: buildTreasuryMetadata(context),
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
        metadata: buildTreasuryMetadata(context),
      },
      context,
    );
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
    const complianceMetadata = buildTreasuryMetadata(context);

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
