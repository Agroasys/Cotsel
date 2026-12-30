/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { SignerActionClass, SignerAuthorization, AuthSession } from './authSessionClient';
import type { RequestContext } from '../middleware/requestContext';
import type { AuthorizedSignerBinding } from '../middleware/auth';
import type { GatewayConfig } from '../config/gatewayConfig';
import type { EmergencyApprovalResolution } from './treasuryPreparationEvidence';
import type { EmergencySweepAction } from './treasuryExactSweep';

export interface TreasuryWorkflowAuditInput {
  reason: string;
  ticketRef: string;
  evidenceReferences?: string[];
  metadata?: Record<string, unknown>;
}

export type SettlementScope = 'V1' | 'V2';

/** Treasury checks the action, finding and components against its own books and the chain. */
export interface OrderV2ResolutionInput {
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
