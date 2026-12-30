/** SPDX-License-Identifier: Apache-2.0 */
import { setTimeout as delay } from 'node:timers/promises';
import { GatewayError } from '../errors';
import { Logger } from '../logging/logger';
import {
  createTradeCommandDraft,
  type CreateTradeCommandClaim,
  type CreateTradeCommandObservation,
  type CreateTradeCommandStore,
  type CreateTradeRedriveRequest,
} from './createTradeCommandStore';
import {
  assertCreateTradeAuthorization,
  normalizeCreateTradeRequest,
  recordCreateTradeAcceptance,
  requireCreateTradeHandoff,
  runAcceptedCreateTrade,
} from './gaslessCreateTradeWorkflow';
import type {
  GaslessCreateTradeExecutionInput,
  GaslessCreateTradeExecutionResult,
} from './gaslessExecutionTypes';
import {
  isGaslessTransactionOutcomePendingError,
  isGaslessTransactionRevertedError,
} from './gaslessTransactionLifecycle';
import type { GaslessWorkflowContext } from './gaslessWorkflowContext';
import type { SettlementEventType } from './settlementStoreTypes';
import { maintainCreateTradeSigningLease } from './createTradeSigningLease';
import type { VersionOneTermsCheck } from './versionOneTerms';

const DIAGNOSTIC_CODES = new Set([
  'AUTH_REQUIRED',
  'FORBIDDEN',
  'VALIDATION_ERROR',
  'WALLET_SIGNER_REQUIRED',
  'SIGNER_NOT_AUTHORIZED',
  'SIGNER_POLICY_RESTRICTED',
  'UPSTREAM_UNAVAILABLE',
  'CONFLICT',
  'NOT_FOUND',
  'INTERNAL_ERROR',
]);
const DIAGNOSTIC_REASONS = new Set([
  'command_signing_fence_unavailable',
  'operator_kill_switch',
  'new_trade_intake_paused',
  'settlement_client_upgrade_required',
  'order_escrow_required',
  'legacy_terms_unattributed',
]);

/** Provider errors and authorization payloads must never become diagnostic text. */
function boundedFailure(error: unknown) {
  const reason = error instanceof GatewayError ? error.details?.reason : undefined;
  return {
    errorCode:
      error instanceof GatewayError && DIAGNOSTIC_CODES.has(error.code)
        ? error.code
        : 'INTERNAL_ERROR',
    ...(typeof reason === 'string' && DIAGNOSTIC_REASONS.has(reason)
      ? { failureCode: reason }
      : {}),
  };
}

export function createTradeCommandRuntime(
  commands: CreateTradeCommandStore,
  workflow: () => GaslessWorkflowContext,
  options: {
    broadcastPaused?: boolean;
    requestWaitMs?: number;
    pollMs?: number;
    drainTimeoutMs?: number;
    checkSignerReadiness?: () => Promise<void>;
    requireVersionOneTerms?: VersionOneTermsCheck;
  } = {},
) {
  const pollMs = options.pollMs ?? 1_000;
  const requestWaitMs = options.requestWaitMs ?? 60_000;
  const activeWaits = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let current: Promise<void> | undefined;
  let stopping = false;
  let status: Awaited<ReturnType<CreateTradeCommandStore['queueStatus']>> | undefined;

  async function deferBeforeSigning(
    claim: CreateTradeCommandClaim,
    error: unknown,
    stage: string,
    state: 'leased' | 'signing',
  ): Promise<void> {
    const reason =
      error instanceof GatewayError &&
      error.statusCode >= 400 &&
      error.statusCode < 500 &&
      error.details?.reason !== 'command_signing_fence_unavailable'
        ? 'pre_signing_validation'
        : stage === 'terms_check'
          ? 'terms_unavailable'
          : 'pre_signing_unavailable';
    await commands.preSigningFailure(claim, reason, state);
    Logger.warn('Durable create-trade attempt ended before signing', {
      commandId: claim.commandId,
      requestId: claim.input.requestId,
      chainId: claim.input.chainId,
      contractAddress: claim.input.contractAddress,
      reason,
      stage,
      ...boundedFailure(error),
    });
  }

  async function execute(claim: CreateTradeCommandClaim): Promise<void> {
    const context = workflow();
    let signing = false;
    let stage = 'validation';
    try {
      const normalized = normalizeCreateTradeRequest(context, claim.input);
      assertCreateTradeAuthorization(context, normalized);
      stage = 'handoff_lookup';
      const handoff = await requireCreateTradeHandoff(context, normalized);
      // A command stored before this rule existed is checked here, before anything is signed.
      stage = 'terms_check';
      if (!claim.termsVerified) await options.requireVersionOneTerms?.(normalized, handoff);
      stage = 'acceptance_evidence';
      const events = await context.settlementService.listExecutionEvents(handoff.handoffId);
      const accepted = events.find(
        (event) => event.eventType === 'accepted' && event.requestId === normalized.requestId,
      );
      if (!accepted)
        throw new GatewayError(409, 'CONFLICT', 'Command acceptance evidence is missing');

      await runAcceptedCreateTrade(
        context,
        normalized,
        { event: accepted, handoff },
        async (perform) => {
          stage = 'signer_preflight';
          await options.checkSignerReadiness?.();
          if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
          assertCreateTradeAuthorization(context, normalized);
          stage = 'signing_fence';
          await commands.beginSigning(claim);
          signing = true;
          const lease = maintainCreateTradeSigningLease(commands, claim);
          let executorStarted = false;
          try {
            const result = await perform(() => {
              if (stopping)
                throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
              assertCreateTradeAuthorization(context, normalized);
              lease.assertActive();
              executorStarted = true;
            });
            lease.assertActive();
            stage = 'completion_recording';
            await commands.complete(claim, result.txHash);
            return result;
          } catch (error) {
            if (!executorStarted) {
              try {
                await deferBeforeSigning(claim, error, stage, 'signing');
              } catch (recordingError) {
                Logger.error('Durable create-trade pre-signing failure could not be recorded', {
                  commandId: claim.commandId,
                  requestId: claim.input.requestId,
                  stage,
                  ...boundedFailure(recordingError),
                });
              }
              throw error;
            }
            const transactionHash =
              isGaslessTransactionOutcomePendingError(error) ||
              isGaslessTransactionRevertedError(error)
                ? error.transactionHash
                : undefined;
            try {
              await commands.unknown(claim, transactionHash);
            } catch (recordingError) {
              Logger.error('Durable create-trade signing outcome could not be recorded', {
                commandId: claim.commandId,
                requestId: claim.input.requestId,
                chainId: claim.input.chainId,
                contractAddress: claim.input.contractAddress,
                stage: 'outcome_recording',
                ...boundedFailure(recordingError),
              });
            }
            Logger.warn('Durable create-trade signing outcome requires reconciliation', {
              commandId: claim.commandId,
              requestId: claim.input.requestId,
              chainId: claim.input.chainId,
              contractAddress: claim.input.contractAddress,
              stage,
              ...boundedFailure(error),
            });
            throw error;
          } finally {
            await lease.stop();
          }
        },
        (observedStage) => {
          stage = observedStage;
        },
      );
    } catch (error) {
      if (!signing) await deferBeforeSigning(claim, error, stage, 'leased');
    }
  }

  function runOnce(): Promise<void> {
    if (current) return current;
    if (stopping) return Promise.resolve();
    current = (async () => {
      let stage = 'recovery';
      try {
        await commands.recover();
        stage = 'queue_status';
        status = await commands.queueStatus();
        if (stopping || options.broadcastPaused) return;
        stage = 'claim';
        const claim = await commands.claim();
        if (claim) {
          try {
            stage = 'execution';
            await execute(claim);
          } finally {
            stage = 'queue_status';
            status = await commands.queueStatus();
          }
        }
      } catch (error) {
        status = undefined;
        Logger.error('Durable create-trade worker cycle failed', {
          stage,
          ...boundedFailure(error),
        });
        throw error;
      }
    })().finally(() => {
      current = undefined;
    });
    return current;
  }

  function wake(): void {
    // runOnce records bounded diagnostics for both scheduled and manual cycles.
    void runOnce().catch(() => undefined);
  }

  async function committedResult(
    context: GaslessWorkflowContext,
    observation: CreateTradeCommandObservation,
  ): Promise<GaslessCreateTradeExecutionResult> {
    const allEvents = await context.settlementService.listExecutionEvents(observation.handoffId);
    const events = allEvents.filter((event) => event.requestId === observation.requestId);
    const find = (type: SettlementEventType) => events.find((event) => event.eventType === type);
    const acceptedEvent = find('accepted');
    const queuedEvent = find('queued');
    const simulationEvent = find('simulation_completed');
    const submittedEvent =
      find('submitted') ??
      (observation.state === 'observed' && observation.outcomeStatus === 'confirmed'
        ? (find('confirmation_pending') ?? find('confirmed'))
        : undefined);
    const confirmedEvent = find('confirmed');
    const handoff = await context.store.getHandoff(observation.handoffId);
    const hash = observation.transactionHash;
    const confirmed = observation.outcomeStatus === 'confirmed';
    if (
      !acceptedEvent ||
      !queuedEvent ||
      !simulationEvent ||
      !submittedEvent ||
      !handoff ||
      !hash ||
      observation.currentOutcomeHash !== hash ||
      submittedEvent.txHash !== hash ||
      observation.currentOutcomeFailure === 'FINALIZED_BLOCK_ORPHANED' ||
      !['confirmation_pending', 'confirmed'].includes(observation.outcomeStatus ?? '') ||
      handoff.txHash !== hash ||
      handoff.reconciliationStatus === 'drift' ||
      !['submitted', 'confirmation_pending', 'confirmed'].includes(handoff.executionStatus) ||
      (observation.state === 'observed' && !confirmed) ||
      (confirmed && (handoff.executionStatus !== 'confirmed' || confirmedEvent?.txHash !== hash))
    ) {
      throw commandUnavailable(observation, 'command_projection_unavailable');
    }
    return {
      handoff,
      acceptedEvent,
      queuedEvent,
      simulationEvent,
      submittedEvent,
      confirmedEvent: confirmed ? confirmedEvent : undefined,
      txHash: hash,
    };
  }

  function commandUnavailable(observation: CreateTradeCommandObservation, reason: string) {
    const observed = observation.outcomeStatus;
    const reverted = observed === 'reverted';
    return new GatewayError(
      reverted ? 502 : 503,
      'UPSTREAM_UNAVAILABLE',
      reverted
        ? 'Gasless transaction reverted on-chain'
        : 'Durable create-trade command requires observation',
      {
        commandId: observation.commandId,
        requestId: observation.requestId,
        reason,
        ...(observation.transactionHash ? { transactionHash: observation.transactionHash } : {}),
        ...(observed === 'broadcast_unknown' || observed === 'confirmation_pending' || reverted
          ? { outcome: observed }
          : {}),
      },
    );
  }

  return {
    start(): void {
      if (timer || stopping) return;
      timer = setInterval(wake, pollMs);
      timer.unref();
      wake();
    },
    async stop(): Promise<void> {
      stopping = true;
      clearInterval(timer);
      activeWaits.abort();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          current?.catch(() => undefined),
          new Promise<void>((resolve) => {
            deadline = setTimeout(resolve, options.drainTimeoutMs ?? 15_000);
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    },
    runOnce,
    queueStatus: () => status,
    inspect: (commandId: string) => commands.inspect(commandId),
    neverSigned: (handoffId: string, owner: string) => commands.neverSigned(handoffId, owner),
    async redrive(input: CreateTradeRedriveRequest): Promise<CreateTradeCommandObservation | null> {
      if (stopping) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Command recovery is unavailable');
      }
      await commands.redrive(input, async (stored, termsVerified) => {
        if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
        const context = workflow();
        const normalized = normalizeCreateTradeRequest(context, stored);
        assertCreateTradeAuthorization(context, normalized);
        const handoff = await requireCreateTradeHandoff(context, normalized);
        if (!termsVerified) await options.requireVersionOneTerms?.(normalized, handoff);
        await context.executor.simulateCreateTrade(normalized);
        if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
        assertCreateTradeAuthorization(context, normalized);
      });
      if (timer && !stopping) wake();
      return commands.inspect(input.commandId);
    },
    async submit(
      input: GaslessCreateTradeExecutionInput,
    ): Promise<GaslessCreateTradeExecutionResult> {
      const context = workflow();
      const normalized = normalizeCreateTradeRequest(context, input);
      const handoff = await requireCreateTradeHandoff(context, normalized);
      const draft = createTradeCommandDraft(normalized, context.usdcAddress);
      let observation = await commands.match(draft);
      if (!observation) {
        if (stopping)
          throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Gateway is shutting down');
        assertCreateTradeAuthorization(context, normalized);
        // Only a new command is checked, so a retry can still read its recorded outcome.
        await options.requireVersionOneTerms?.(normalized, handoff);
        await recordCreateTradeAcceptance(context, normalized, handoff, {
          ...draft,
          termsVerified: options.requireVersionOneTerms !== undefined,
        });
        observation = await commands.match(draft);
      }
      if (!observation)
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Command status is unavailable');
      if (timer && !stopping) wake();

      const deadline = performance.now() + requestWaitMs;
      while (true) {
        switch (observation.state) {
          case 'completed':
            return committedResult(context, observation);
          case 'observed':
            if (observation.outcomeStatus === 'confirmed')
              return committedResult(context, observation);
            throw commandUnavailable(observation, observation.failureCode ?? observation.state);
          case 'unknown':
          case 'dead_letter':
            throw commandUnavailable(observation, observation.failureCode ?? observation.state);
        }
        if (stopping || performance.now() >= deadline) break;
        try {
          await delay(Math.min(250, Math.max(1, deadline - performance.now())), undefined, {
            signal: activeWaits.signal,
          });
        } catch (error) {
          if (stopping) break;
          throw error;
        }
        observation = (await commands.inspect(draft.commandId)) ?? observation;
      }
      throw commandUnavailable(observation, 'command_wait_elapsed');
    },
  };
}

export type CreateTradeCommandRuntime = ReturnType<typeof createTradeCommandRuntime>;
