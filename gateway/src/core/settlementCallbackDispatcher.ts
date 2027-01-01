/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomUUID } from 'crypto';
import { GatewayError } from '../errors';
import { GatewayConfig } from '../config/env';
import { Logger } from '../logging/logger';
import { SettlementStore } from './settlementStore';
import type { SettlementCallbackDeliveryRecord } from './settlementStoreTypes';
import { createServiceAuthHeaders } from './serviceAuth';
import type { GatewayErrorHandlerWorkflow } from './errorHandlerWorkflow';

interface CallbackDispatcherOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  failedOperationWorkflow?: GatewayErrorHandlerWorkflow;
  workerId?: string;
}

function computeBackoffMs(
  attemptCount: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
): number {
  const backoff = initialBackoffMs * 2 ** Math.max(0, attemptCount - 1);
  return Math.min(maxBackoffMs, backoff);
}

export class SettlementCallbackDispatcher {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly failedOperationWorkflow?: GatewayErrorHandlerWorkflow;
  private readonly workerId: string;
  private readonly leaseDurationMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private consecutivePollFailures = 0;
  private pollStallReported = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly store: SettlementStore,
    options: CallbackDispatcherOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.failedOperationWorkflow = options.failedOperationWorkflow;
    this.workerId = options.workerId ?? randomUUID();
    this.leaseDurationMs = Math.max(30_000, this.config.settlementCallbackRequestTimeoutMs * 2);
  }

  start(): void {
    if (!this.config.settlementCallbackEnabled || this.timer) {
      return;
    }

    const poll = () => {
      void this.processDueDeliveries().catch((error: unknown) => {
        this.consecutivePollFailures = Math.min(this.consecutivePollFailures + 1, 3);
        const identity = error instanceof GatewayError ? error.details : undefined;
        const metadata = {
          ...(typeof identity?.deliveryId === 'string' ? { deliveryId: identity.deliveryId } : {}),
          ...(typeof identity?.handoffId === 'string' ? { handoffId: identity.handoffId } : {}),
          consecutiveFailureCount: this.consecutivePollFailures,
        };
        Logger.error('Settlement callback polling failed', {
          errorCode: 'SETTLEMENT_CALLBACK_POLL_FAILED',
          ...metadata,
        });
        if (this.consecutivePollFailures === 3 && !this.pollStallReported) {
          this.pollStallReported = true;
          Logger.error('Settlement callback polling stalled', {
            errorCode: 'SETTLEMENT_CALLBACK_POLL_STALLED',
            ...metadata,
          });
        }
      });
    };
    this.timer = setInterval(poll, this.config.settlementCallbackPollIntervalMs);
    poll();
  }

  stop(): void {
    if (!this.timer) {
      return;
    }

    clearInterval(this.timer);
    this.timer = null;
  }

  async processDueDeliveries(limit = 25): Promise<void> {
    if (this.running || !this.config.settlementCallbackEnabled) {
      return;
    }

    this.running = true;
    try {
      const due = await this.store.getDueCallbackDeliveries(limit, this.now().toISOString());
      this.consecutivePollFailures = 0;
      this.pollStallReported = false;
      for (const delivery of due) {
        await this.processDelivery(delivery.deliveryId);
      }
    } finally {
      this.running = false;
    }
  }

  /** Attempts a dead-lettered delivery once and returns the status recorded for it afterwards. */
  async replayDeadLetterDelivery(
    deliveryId: string,
  ): Promise<SettlementCallbackDeliveryRecord['status']> {
    const requeued = await this.store.requeueCallbackDelivery(deliveryId, this.now().toISOString());
    if (requeued) await this.processDelivery(deliveryId);

    const delivery = await this.store.getCallbackDelivery(deliveryId);
    if (!delivery) {
      throw new GatewayError(404, 'NOT_FOUND', 'Settlement callback delivery not found', {
        deliveryId,
      });
    }
    return delivery.status;
  }

  private async processDelivery(deliveryId: string): Promise<void> {
    const attemptedAtDate = this.now();
    const attemptedAt = attemptedAtDate.toISOString();
    const leaseExpiresAt = new Date(attemptedAtDate.getTime() + this.leaseDurationMs).toISOString();
    const leaseToken = `${this.workerId}:${randomUUID()}`;
    const delivery = await this.store.markCallbackDelivering(
      deliveryId,
      leaseToken,
      attemptedAt,
      leaseExpiresAt,
    );
    if (!delivery) {
      return;
    }

    try {
      const callbackUrl = this.config.settlementCallbackUrl!;
      const payload = delivery.requestBody;
      const url = new URL(callbackUrl);
      const headers = createServiceAuthHeaders({
        apiKey: this.config.settlementCallbackApiKey!,
        apiSecret: this.config.settlementCallbackApiSecret!,
        method: 'POST',
        path: url.pathname,
        query: url.search,
        body: payload,
      });

      const response = await this.fetchImpl(callbackUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Request-Id': delivery.requestId,
          ...headers,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.settlementCallbackRequestTimeoutMs),
      });

      if (response.ok) {
        const completed = await this.store.markCallbackDelivered(
          deliveryId,
          leaseToken,
          this.now().toISOString(),
          response.status,
        );
        if (!completed) {
          Logger.warn('Settlement callback completion ignored after lease ownership changed', {
            deliveryId,
            handoffId: delivery.handoffId,
            eventId: delivery.eventId,
          });
          return;
        }
        Logger.info('Settlement callback delivered', {
          deliveryId,
          handoffId: delivery.handoffId,
          eventId: delivery.eventId,
          responseStatus: response.status,
        });
        return;
      }

      await this.scheduleFailure(delivery, `HTTP ${response.status}`, response.status, leaseToken);
    } catch (error) {
      await this.scheduleFailure(
        delivery,
        error instanceof Error ? error.message : String(error),
        null,
        leaseToken,
      );
    }
  }

  private async scheduleFailure(
    delivery: { deliveryId: string; handoffId: string; eventId: string; attemptCount: number },
    message: string,
    responseStatus: number | null,
    leaseToken: string,
  ): Promise<void> {
    const deadLetter = delivery.attemptCount >= this.config.settlementCallbackMaxAttempts;
    const nextAttemptAt = new Date(
      this.now().getTime() +
        computeBackoffMs(
          delivery.attemptCount,
          this.config.settlementCallbackInitialBackoffMs,
          this.config.settlementCallbackMaxBackoffMs,
        ),
    ).toISOString();

    const updated = await this.store.markCallbackFailed(delivery.deliveryId, leaseToken, {
      attemptedAt: this.now().toISOString(),
      responseStatus,
      errorMessage: message,
      nextAttemptAt,
      deadLetter,
    });
    if (!updated) {
      Logger.warn('Settlement callback failure ignored after lease ownership changed', {
        deliveryId: delivery.deliveryId,
        handoffId: delivery.handoffId,
        eventId: delivery.eventId,
      });
      return;
    }

    Logger.warn('Settlement callback delivery failed', {
      deliveryId: delivery.deliveryId,
      handoffId: delivery.handoffId,
      eventId: delivery.eventId,
      responseStatus,
      deadLetter,
      error: message,
    });

    if (deadLetter && this.failedOperationWorkflow) {
      const callbackDelivery = await this.store.getCallbackDelivery(delivery.deliveryId);
      if (callbackDelivery) {
        await this.failedOperationWorkflow.captureSettlementCallbackDeadLetter({
          deliveryId: callbackDelivery.deliveryId,
          handoffId: callbackDelivery.handoffId,
          eventId: callbackDelivery.eventId,
          targetUrl: callbackDelivery.targetUrl,
          requestId: callbackDelivery.requestId,
          requestPayload: callbackDelivery.requestBody,
          responseStatus,
          errorMessage: message,
        });
      }
    }
  }
}
