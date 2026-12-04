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

export function createTradeCommandRuntime(
  commands: CreateTradeCommandStore,
  workflow: () => GaslessWorkflowContext,
  options: {
    broadcastPaused?: boolean;
    requestWaitMs?: number;
    pollMs?: number;
    drainTimeoutMs?: number;
    withRecoveryLock?: <T>(operation: () => Promise<T>) => Promise<T>;
  } = {},
) {
  const pollMs = options.pollMs ?? 1_000;
  const requestWaitMs = options.requestWaitMs ?? 60_000;
  const activeWaits = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let current: Promise<void> | undefined;
  let stopping = false;
  let status: Awaited<ReturnType<CreateTradeCommandStore['queueStatus']>> | undefined;

  async function execute(claim: CreateTradeCommandClaim): Promise<void> {
    const context = workflow();
    let signing = false;
    try {
      const normalized = normalizeCreateTradeRequest(context, claim.input);
      assertCreateTradeAuthorization(context, normalized);
      const handoff = await requireCreateTradeHandoff(context, normalized);
      const events = await context.settlementService.listExecutionEvents(handoff.handoffId);
      const accepted = events.find(
        (event) => event.eventType === 'accepted' && event.requestId === normalized.requestId,
      );
      if (!accepted)
        throw new GatewayError(409, 'CONFLICT', 'Command acceptance evidence is missing');

      await runAcceptedCreateTrade(context, normalized, { event: accepted, handoff }, (perform) =>
        context.enqueueBroadcast(async () => {
          if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
          assertCreateTradeAuthorization(context, normalized);
          await commands.beginSigning(claim);
          signing = true;
          try {
            if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
            assertCreateTradeAuthorization(context, normalized);
            const result = await perform();
            await commands.complete(claim, result.txHash);
            return result;
          } catch (error) {
            const transactionHash =
              isGaslessTransactionOutcomePendingError(error) ||
              isGaslessTransactionRevertedError(error)
                ? error.transactionHash
                : undefined;
            try {
              await commands.unknown(claim, transactionHash);
            } catch {
              Logger.error('Durable create-trade signing outcome could not be recorded', {
                commandId: claim.commandId,
                requestId: claim.input.requestId,
                chainId: claim.input.chainId,
                contractAddress: claim.input.contractAddress,
              });
            }
            Logger.warn('Durable create-trade signing outcome requires reconciliation', {
              commandId: claim.commandId,
              requestId: claim.input.requestId,
              chainId: claim.input.chainId,
              contractAddress: claim.input.contractAddress,
            });
            throw error;
          }
        }),
      );
    } catch (error) {
      if (!signing) {
        const reason =
          error instanceof GatewayError &&
          error.statusCode >= 400 &&
          error.statusCode < 500 &&
          error.details?.reason !== 'command_signing_fence_unavailable'
            ? 'pre_signing_validation'
            : 'pre_signing_unavailable';
        await commands.preSigningFailure(claim, reason);
        Logger.warn('Durable create-trade attempt ended before signing', {
          commandId: claim.commandId,
          requestId: claim.input.requestId,
          chainId: claim.input.chainId,
          contractAddress: claim.input.contractAddress,
          reason,
        });
      }
    }
  }

  function runOnce(): Promise<void> {
    if (current) return current;
    if (stopping) return Promise.resolve();
    current = (async () => {
      try {
        await commands.recover();
        status = await commands.queueStatus();
        if (stopping || options.broadcastPaused) return;
        const claim = await commands.claim();
        if (claim) {
          try {
            await execute(claim);
          } finally {
            status = await commands.queueStatus();
          }
        }
      } catch (error) {
        status = undefined;
        throw error;
      }
    })().finally(() => {
      current = undefined;
    });
    return current;
  }

  function wake(): void {
    void runOnce().catch(() => {
      Logger.error('Durable create-trade worker cycle failed');
    });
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
    async redrive(input: CreateTradeRedriveRequest): Promise<CreateTradeCommandObservation | null> {
      if (stopping || !options.withRecoveryLock) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Command recovery is unavailable');
      }
      await options.withRecoveryLock(() =>
        commands.redrive(input, async (stored) => {
          if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
          const context = workflow();
          const normalized = normalizeCreateTradeRequest(context, stored);
          assertCreateTradeAuthorization(context, normalized);
          await requireCreateTradeHandoff(context, normalized);
          await context.executor.simulateCreateTrade(normalized);
          if (stopping) throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Worker is stopping');
          assertCreateTradeAuthorization(context, normalized);
        }),
      );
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
        await recordCreateTradeAcceptance(context, normalized, handoff, draft);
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
