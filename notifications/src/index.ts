import { scrubString, serializeTelemetryRecord } from '@agroasys/shared-telemetry';
import { assertRegisteredNotificationType } from './envelope';

export type NotificationSeverity = 'info' | 'warning' | 'critical';
export type NotificationSeverityRoute = 'informational' | 'operations' | 'pager';

export const NOTIFICATION_ROUTING_VERSION = '2026-02-21';
export const DEFAULT_TEMPLATE_VERSION = 'generic-v1';

export const NOTIFICATION_TEMPLATE_VERSIONS: Record<string, string> = {
  ORACLE_TRIGGER_TERMINAL_FAILURE: 'oracle-terminal-v1',
  ORACLE_TRIGGER_EXHAUSTED_NEEDS_REDRIVE: 'oracle-redrive-v1',
  ORACLE_CONFIRMATION_TIMEOUT: 'oracle-confirmation-timeout-v1',
  RECONCILIATION_CRITICAL_DRIFT: 'reconciliation-critical-drift-v1',
  INDEXER_POISON_LOG: 'indexer-poison-log-v1',
  RECONCILIATION_COVERAGE_GAP: 'reconciliation-coverage-gap-v1',
  RECONCILIATION_COVERAGE_BACKLOG: 'reconciliation-coverage-backlog-v1',
  RECONCILIATION_RUN_ABANDONED: 'reconciliation-run-abandoned-v1',
  RECONCILIATION_TRADE_CONTAINED: 'reconciliation-trade-contained-v1',
  RECONCILIATION_TRADE_PAUSE_UNCONFIRMED: 'reconciliation-trade-pause-unconfirmed-v1',
  NOTIFICATION_ESCALATION: 'notification-escalation-v1',
};

export interface NotificationEvent {
  source: 'oracle' | 'reconciliation' | string;
  type: string;
  severity: NotificationSeverity;
  dedupKey: string;
  message: string;
  correlation: {
    tradeId?: string;
    actionKey?: string;
    requestId?: string;
    txHash?: string;
    runKey?: string;
    mismatchCode?: string;
  };
  metadata?: Record<string, string | number | boolean | null>;
}

export interface NotificationLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** What a producer needs: raise an event and learn whether it was accepted. */
export interface Notifier {
  notify(event: NotificationEvent): Promise<boolean>;
}

/** One delivery attempt to one route, throwing when the route did not accept it. */
export interface NotificationTransport {
  deliver(event: NotificationEvent): Promise<void>;
}

export interface WebhookNotifierConfig {
  enabled: boolean;
  webhookUrl?: string;
  cooldownMs: number;
  requestTimeoutMs?: number;
  retryAttempts?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  logger?: NotificationLogger;
}

/**
 * A route that did not accept a notification.
 *
 * The message names the HTTP status or the transport failure and never the
 * webhook URL, because it is persisted as outbox evidence and the URL is a
 * credential.
 */
export class NotificationDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationDeliveryError';
  }
}

interface SlackPayload {
  text: string;
  attachments: Array<{
    color: string;
    fields: Array<{
      title: string;
      value: string;
      short: boolean;
    }>;
  }>;
}

/**
 * Metadata keys rendered into the webhook body, per event type.
 *
 * Metadata is otherwise kept out of the payload, so a producer cannot leak a
 * field by adding it. The escalation page is the exception that needs it: it
 * is the duty owner's only copy of an alert the primary route never delivered.
 * Long fields render full-width.
 */
const RENDERED_METADATA_FIELDS: Record<string, ReadonlyArray<[key: string, long: boolean]>> = {
  NOTIFICATION_ESCALATION: [
    ['escalationReason', false],
    ['originalType', false],
    ['originalMessage', true],
    ['originalDedupKey', true],
    ['outboxId', false],
    ['deliveryAttempts', false],
    ['occurrences', false],
    ['firstRaisedAt', false],
    ['lastError', true],
  ],
};

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_ATTEMPTS = 0;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRY_DELAY_MS = 2000;
const MAX_RETRY_ATTEMPTS_CAP = 5;

export class WebhookNotifier implements Notifier, NotificationTransport {
  private readonly dedupCache = new Map<string, number>();

  constructor(private readonly config: WebhookNotifierConfig) {}

  private logInfo(message: string, meta?: Record<string, unknown>): void {
    if (this.config.logger) {
      this.config.logger.info(message, meta);
      return;
    }

    console.log(serializeTelemetryRecord({ level: 'info', message, ...meta }));
  }

  private logWarn(message: string, meta?: Record<string, unknown>): void {
    if (this.config.logger) {
      this.config.logger.warn(message, meta);
      return;
    }

    console.warn(serializeTelemetryRecord({ level: 'warn', message, ...meta }));
  }

  private logError(message: string, meta?: Record<string, unknown>): void {
    if (this.config.logger) {
      this.config.logger.error(message, meta);
      return;
    }

    console.error(serializeTelemetryRecord({ level: 'error', message, ...meta }));
  }

  private colorForSeverity(severity: NotificationSeverity): string {
    if (severity === 'critical') return '#d32f2f';
    if (severity === 'warning') return '#f57c00';
    return '#1976d2';
  }

  private severityRouteForSeverity(severity: NotificationSeverity): NotificationSeverityRoute {
    if (severity === 'critical') return 'pager';
    if (severity === 'warning') return 'operations';
    return 'informational';
  }

  private templateVersionForType(type: string): string {
    return NOTIFICATION_TEMPLATE_VERSIONS[type] ?? DEFAULT_TEMPLATE_VERSION;
  }

  private normalizeRetryAttempts(): number {
    const configured = this.config.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
    const normalized = Math.trunc(configured);
    if (normalized <= 0) {
      return 0;
    }

    return Math.min(normalized, MAX_RETRY_ATTEMPTS_CAP);
  }

  private normalizeRetryDelayMs(): number {
    const configured = this.config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    return Math.max(0, Math.trunc(configured));
  }

  private normalizeMaxRetryDelayMs(baseDelayMs: number): number {
    const configured = this.config.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const normalized = Math.max(0, Math.trunc(configured));
    return Math.max(baseDelayMs, normalized);
  }

  private retryDelayForAttempt(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
    const exponent = Math.max(0, attempt - 1);
    const delay = baseDelayMs * Math.pow(2, exponent);
    return Math.min(delay, maxDelayMs);
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private isInCooldown(dedupKey: string): boolean {
    const now = Date.now();
    const previousTimestamp = this.dedupCache.get(dedupKey);

    return Boolean(previousTimestamp && now - previousTimestamp < this.config.cooldownMs);
  }

  private markSent(dedupKey: string): void {
    this.dedupCache.set(dedupKey, Date.now());
  }

  private toSlackPayload(event: NotificationEvent): SlackPayload {
    const templateVersion = this.templateVersionForType(event.type);
    const severityRoute = this.severityRouteForSeverity(event.severity);
    const correlationRows: Array<[string, string | undefined]> = [
      ['tradeId', event.correlation.tradeId],
      ['actionKey', event.correlation.actionKey],
      ['requestId', event.correlation.requestId],
      ['txHash', event.correlation.txHash],
      ['runKey', event.correlation.runKey],
      ['mismatchCode', event.correlation.mismatchCode],
      ['templateVersion', templateVersion],
      ['severityRoute', severityRoute],
      ['routingVersion', NOTIFICATION_ROUTING_VERSION],
    ];

    const fields = correlationRows
      .filter(([, value]) => Boolean(value))
      .map(([title, value]) => ({
        title,
        value: value as string,
        short: true,
      }));

    const metadataFields = (RENDERED_METADATA_FIELDS[event.type] ?? [])
      .map(([key, long]) => ({ key, long, value: event.metadata?.[key] }))
      .filter(({ value }) => value !== undefined && value !== null && value !== '')
      .map(({ key, long, value }) => ({ title: key, value: String(value), short: !long }));

    return {
      text: `[${event.source}] ${event.type} (${event.severity})`,
      attachments: [
        {
          color: this.colorForSeverity(event.severity),
          // Webhook bodies leave the trust boundary: scrub every rendered value.
          fields: [
            { title: 'message', value: event.message, short: false },
            ...metadataFields,
            ...fields,
          ].map((field) => ({ ...field, value: scrubString(field.value) })),
        },
      ],
    };
  }

  private async post(url: string, payload: SlackPayload, timeoutMs: number): Promise<void> {
    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort();
    }, timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: timeoutController.signal,
      });

      if (!response.ok) {
        throw new NotificationDeliveryError(
          `Webhook responded ${response.status} ${response.statusText}`.trim(),
        );
      }
    } catch (error: unknown) {
      if (error instanceof NotificationDeliveryError) {
        throw error;
      }
      throw new NotificationDeliveryError(
        timeoutController.signal.aborted
          ? `Webhook request timed out after ${timeoutMs}ms`
          : `Webhook request errored: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * One attempt, no cooldown, and a thrown error instead of `false`.
   *
   * This is the outbox dispatcher's transport: the outbox owns retry, backoff
   * and deduplication durably, so repeating them here in process memory would
   * only hide a failure from the row that has to record it.
   */
  async deliver(event: NotificationEvent): Promise<void> {
    if (!this.config.webhookUrl) {
      throw new NotificationDeliveryError('Webhook URL is not configured');
    }

    await this.post(
      this.config.webhookUrl,
      this.toSlackPayload(event),
      this.config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }

  async notify(event: NotificationEvent): Promise<boolean> {
    if (!this.config.enabled) {
      return false;
    }
    // Every delivery path refuses an unregistered type (review R10).
    try {
      assertRegisteredNotificationType(event.type);
    } catch (error: unknown) {
      this.logError('Refused notification with an unregistered type', {
        source: event.source,
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    if (!this.config.webhookUrl) {
      this.logWarn('Notification dropped because webhook URL is not configured', {
        source: event.source,
        type: event.type,
      });
      return false;
    }

    if (this.isInCooldown(event.dedupKey)) {
      this.logInfo('Notification suppressed by cooldown dedup', {
        dedupKey: event.dedupKey,
        cooldownMs: this.config.cooldownMs,
      });
      return false;
    }

    const payload = this.toSlackPayload(event);
    const timeoutMs = this.config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retryAttempts = this.normalizeRetryAttempts();
    const baseDelayMs = this.normalizeRetryDelayMs();
    const maxDelayMs = this.normalizeMaxRetryDelayMs(baseDelayMs);
    const totalAttempts = retryAttempts + 1;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      try {
        await this.post(this.config.webhookUrl, payload, timeoutMs);
        this.markSent(event.dedupKey);

        this.logInfo('Notification sent', {
          source: event.source,
          type: event.type,
          severity: event.severity,
          attempt,
          totalAttempts,
        });

        return true;
      } catch (error: unknown) {
        this.logError('Notification webhook request failed', {
          error: error instanceof Error ? error.message : error,
          source: event.source,
          type: event.type,
          attempt,
          totalAttempts,
        });
      }

      if (attempt < totalAttempts) {
        const delayMs = this.retryDelayForAttempt(attempt, baseDelayMs, maxDelayMs);
        this.logWarn('Retrying notification delivery', {
          source: event.source,
          type: event.type,
          dedupKey: event.dedupKey,
          nextAttempt: attempt + 1,
          totalAttempts,
          delayMs,
        });
        await this.sleep(delayMs);
      }
    }

    return false;
  }
}

export * from './outbox';
export * from './envelope';
export * from './dispatcher';
export * from './backlog';
export * from './durableNotifier';
