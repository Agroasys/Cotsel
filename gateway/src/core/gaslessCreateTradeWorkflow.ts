/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { GatewayError } from '../errors';
import { serializeGasEstimate } from './gaslessExecutionEvidence';
import { recordGaslessExecutionFailure } from './gaslessExecutionFailure';
import type {
  GaslessCreateTradeExecutionInput,
  GaslessCreateTradeExecutionResult,
} from './gaslessExecutionTypes';
import {
  assertAmountsMatchAuthorization,
  assertAuthorizationBindings,
  assertContractMatchesRuntime,
  assertCreateTradePayloadHash,
  assertHandoffMatchesExecution,
} from './gaslessExecutionValidation';
import {
  normalizeCreateTradeInput,
  parseGaslessExpiry,
  requireGaslessChainId,
} from './gaslessRequestNormalization';
import type { GaslessWorkflowContext } from './gaslessWorkflowContext';
import type { SettlementExecutionEventRecord, SettlementHandoffRecord } from './settlementStore';
import type { CreateTradeCommandDraft } from './createTradeCommandStore';
import { projectPersistedGaslessTransaction } from './gaslessTransactionLifecycle';

export function normalizeCreateTradeRequest(
  context: GaslessWorkflowContext,
  input: GaslessCreateTradeExecutionInput,
): GaslessCreateTradeExecutionInput {
  const expiry = new Date(input.expiresAt);
  const normalized = normalizeCreateTradeInput({
    ...input,
    chainId: requireGaslessChainId(input.chainId, context.chainId),
    expiresAt: Number.isNaN(expiry.getTime()) ? input.expiresAt : expiry.toISOString(),
  });
  assertAmountsMatchAuthorization(normalized);
  assertContractMatchesRuntime(normalized, context.escrowAddress);
  return normalized;
}

export function assertCreateTradeAuthorization(
  context: GaslessWorkflowContext,
  input: GaslessCreateTradeExecutionInput,
): void {
  const now = context.now();
  parseGaslessExpiry(input.expiresAt, context.requestMaxTtlSeconds, now);
  assertAuthorizationBindings(input, now);
  assertCreateTradePayloadHash(input);
  context.assertBroadcastOpen('create_trade');
  context.assertCapacityOpen('create_trade');
}

export async function requireCreateTradeHandoff(
  context: GaslessWorkflowContext,
  normalized: GaslessCreateTradeExecutionInput,
): Promise<SettlementHandoffRecord> {
  const handoff = await context.store.getHandoff(normalized.handoffId);
  if (!handoff) {
    throw new GatewayError(404, 'NOT_FOUND', 'Settlement handoff not found', {
      handoffId: normalized.handoffId,
    });
  }
  assertHandoffMatchesExecution(handoff, normalized, context.usdcAddress);
  return handoff;
}

export function recordCreateTradeAcceptance(
  context: GaslessWorkflowContext,
  normalized: GaslessCreateTradeExecutionInput,
  handoff: SettlementHandoffRecord,
  draft?: CreateTradeCommandDraft,
) {
  return context.settlementService.recordExecutionEvent(
    {
      handoffId: normalized.handoffId,
      eventType: 'accepted',
      executionStatus: 'accepted',
      reconciliationStatus: handoff.reconciliationStatus,
      providerStatus: 'gasless_request_accepted',
      detail: 'Gasless create-trade request accepted by Cotsel execution service.',
      metadata: {
        action: 'create_trade',
        chainId: normalized.chainId,
        contractAddress: normalized.contractAddress,
        expiresAt: normalized.expiresAt,
        payloadHash: normalized.payloadHash,
        buyerAddress: normalized.buyerAddress,
        supplierAddress: normalized.supplierAddress,
        ricardianHash: normalized.ricardianHash,
      },
      observedAt: new Date().toISOString(),
      requestId: normalized.requestId,
      sourceApiKeyId: normalized.sourceApiKeyId,
    },
    draft,
  );
}

type CreateTradeAcceptance = Pick<
  Awaited<ReturnType<typeof recordCreateTradeAcceptance>>,
  'event' | 'handoff'
>;

export type CreateTradeWorkflowStage =
  | 'queue_projection'
  | 'simulation'
  | 'simulation_projection'
  | 'execution'
  | 'submitted_projection'
  | 'confirmed_projection';

export async function runAcceptedCreateTrade(
  context: GaslessWorkflowContext,
  normalized: GaslessCreateTradeExecutionInput,
  accepted: CreateTradeAcceptance,
  execute: (
    project: (beforeExecutor?: () => void) => Promise<GaslessCreateTradeExecutionResult>,
  ) => Promise<GaslessCreateTradeExecutionResult>,
  observeStage?: (stage: CreateTradeWorkflowStage) => void,
): Promise<GaslessCreateTradeExecutionResult> {
  observeStage?.('queue_projection');
  const queued = await context.settlementService.recordExecutionEvent({
    handoffId: normalized.handoffId,
    eventType: 'queued',
    executionStatus: 'queued',
    reconciliationStatus: accepted.handoff.reconciliationStatus,
    providerStatus: 'gasless_request_queued',
    detail: 'Gasless create-trade request queued for simulation.',
    metadata: {
      action: 'create_trade',
      payloadHash: normalized.payloadHash,
    },
    observedAt: new Date().toISOString(),
    requestId: normalized.requestId,
    sourceApiKeyId: normalized.sourceApiKeyId,
  });

  observeStage?.('simulation');
  const simulation = await context.executor.simulateCreateTrade(normalized);
  observeStage?.('simulation_projection');
  const simulationEvent = await context.settlementService.recordExecutionEvent({
    handoffId: normalized.handoffId,
    eventType: 'simulation_completed',
    executionStatus: 'queued',
    reconciliationStatus: queued.handoff.reconciliationStatus,
    providerStatus: 'gasless_simulation_completed',
    detail: 'Gasless create-trade transaction simulation completed.',
    metadata: {
      action: 'create_trade',
      gasEstimate: serializeGasEstimate(simulation.gasEstimate),
      payloadHash: normalized.payloadHash,
    },
    observedAt: new Date().toISOString(),
    requestId: normalized.requestId,
    sourceApiKeyId: normalized.sourceApiKeyId,
  });

  return execute(async (beforeExecutor) => {
    observeStage?.('execution');
    if (beforeExecutor) beforeExecutor();
    else context.assertBroadcastOpen('create_trade');
    const execution = await context.executor.executeCreateTrade(normalized);
    return projectPersistedGaslessTransaction(execution.txHash, async () => {
      observeStage?.('submitted_projection');
      const submitted = await context.settlementService.recordExecutionEvent({
        handoffId: normalized.handoffId,
        eventType: 'submitted',
        executionStatus: 'submitted',
        reconciliationStatus: simulationEvent.handoff.reconciliationStatus,
        providerStatus: 'gasless_broadcast_submitted',
        txHash: execution.txHash,
        detail: 'Gasless create-trade transaction submitted by Cotsel.',
        metadata: {
          action: 'create_trade',
          usdcAuthorizationNonce: normalized.usdcAuthorization.nonce,
          payloadHash: normalized.payloadHash,
          chainId: normalized.chainId,
          contractAddress: normalized.contractAddress,
          buyerAddress: normalized.buyerAddress,
          supplierAddress: normalized.supplierAddress,
          totalAmount: normalized.totalAmount,
          logisticsAmount: normalized.logisticsAmount,
          platformFeesAmount: normalized.platformFeesAmount,
          supplierFirstTranche: normalized.supplierFirstTranche,
          supplierSecondTranche: normalized.supplierSecondTranche,
          ricardianHash: normalized.ricardianHash,
        },
        observedAt: new Date().toISOString(),
        requestId: normalized.requestId,
        sourceApiKeyId: normalized.sourceApiKeyId,
      });
      let finalHandoff = submitted.handoff;
      let confirmedEvent: SettlementExecutionEventRecord | undefined;

      if (execution.receipt) {
        observeStage?.('confirmed_projection');
        context.recordExecutionReceipt(execution.receipt);
        const confirmed = await context.settlementService.recordExecutionEvent({
          handoffId: normalized.handoffId,
          eventType: 'confirmed',
          executionStatus: 'confirmed',
          reconciliationStatus: submitted.handoff.reconciliationStatus,
          providerStatus: 'gasless_receipt_confirmed',
          txHash: execution.txHash,
          detail: 'Gasless create-trade transaction confirmed on-chain.',
          metadata: context.buildConfirmedExecutionMetadata(
            'create_trade',
            normalized.payloadHash,
            execution.receipt,
            {
              chainId: normalized.chainId,
              contractAddress: normalized.contractAddress,
              buyerAddress: normalized.buyerAddress,
              supplierAddress: normalized.supplierAddress,
              totalAmount: normalized.totalAmount,
              logisticsAmount: normalized.logisticsAmount,
              platformFeesAmount: normalized.platformFeesAmount,
              supplierFirstTranche: normalized.supplierFirstTranche,
              supplierSecondTranche: normalized.supplierSecondTranche,
              ricardianHash: normalized.ricardianHash,
            },
          ),
          observedAt: new Date().toISOString(),
          requestId: normalized.requestId,
          sourceApiKeyId: normalized.sourceApiKeyId,
        });
        finalHandoff = confirmed.handoff;
        confirmedEvent = confirmed.event;
      }

      return {
        handoff: finalHandoff,
        acceptedEvent: accepted.event,
        queuedEvent: queued.event,
        simulationEvent: simulationEvent.event,
        submittedEvent: submitted.event,
        confirmedEvent,
        txHash: execution.txHash,
      };
    });
  });
}

export async function executeCreateTradeWorkflow(
  context: GaslessWorkflowContext,
  input: GaslessCreateTradeExecutionInput,
): Promise<GaslessCreateTradeExecutionResult> {
  parseGaslessExpiry(input.expiresAt, context.requestMaxTtlSeconds, context.now());
  const normalized = normalizeCreateTradeRequest(context, input);
  assertCreateTradeAuthorization(context, normalized);
  const handoff = await requireCreateTradeHandoff(context, normalized);
  const accepted = await recordCreateTradeAcceptance(context, normalized, handoff);
  try {
    return await runAcceptedCreateTrade(context, normalized, accepted, (execute) =>
      context.enqueueBroadcast(execute),
    );
  } catch (error) {
    return recordGaslessExecutionFailure(
      context,
      {
        handoffId: normalized.handoffId,
        reconciliationStatus: accepted.handoff.reconciliationStatus,
        action: 'create_trade',
        payloadHash: normalized.payloadHash,
        requestId: normalized.requestId,
        sourceApiKeyId: normalized.sourceApiKeyId,
      },
      error,
    );
  }
}
