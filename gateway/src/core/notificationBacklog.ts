/** SPDX-License-Identifier: Apache-2.0 */
import type { GatewayConfig } from '../config/env';
import { GatewayError } from '../errors';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';

export const NOTIFICATION_OWNERS = ['oracle', 'reconciliation', 'indexer'] as const;
export type NotificationOwner = (typeof NOTIFICATION_OWNERS)[number];

export interface NotificationStats {
  pending: number;
  oldestPendingAgeMs: number | null;
  deadLetters: number;
  awaitingEscalation: number;
}

export interface NotificationOwnerSummary {
  service: NotificationOwner;
  state: 'available' | 'unavailable' | 'not_configured';
  observedAt: string | null;
  stats: NotificationStats | null;
}

export interface NotificationBacklogPage {
  service: NotificationOwner;
  observedAt: string;
  stats: NotificationStats;
  items: Record<string, string | number | null>[];
  pagination: { limit: number; offset: number; hasMore: boolean };
}

export interface NotificationBacklogReader {
  getSummary(): Promise<NotificationOwnerSummary[]>;
  getPage(
    service: NotificationOwner,
    page: { limit: number; offset: number },
  ): Promise<NotificationBacklogPage>;
}

const text = (value: unknown) => typeof value === 'string' && value.length > 0;
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const time = (value: unknown) =>
  text(value) &&
  /^\d{4}-\d{2}-\d{2}T/.test(String(value)) &&
  !Number.isNaN(Date.parse(String(value)));
const optional = (check: (value: unknown) => boolean) => (value: unknown) =>
  value === null || check(value);
const oneOf =
  (...allowed: string[]) =>
  (value: unknown) =>
    allowed.includes(String(value));

const STATS = {
  pending: count,
  oldestPendingAgeMs: optional(count),
  deadLetters: count,
  awaitingEscalation: count,
};
const ITEM = {
  id: text,
  eventType: text,
  severity: oneOf('info', 'warning', 'critical'),
  state: oneOf('PENDING', 'DEAD_LETTER'),
  attempts: count,
  occurrences: count,
  lastError: optional(text),
  createdAt: time,
  lastSeenAt: time,
  nextAttemptAt: optional(time),
  deadLetteredAt: optional(time),
  escalatedAt: optional(time),
  escalationReason: optional(oneOf('DEAD_LETTER', 'DELIVERY_OVERDUE')),
  escalationAttempts: count,
  escalationLastError: optional(text),
  redrivenAs: optional(text),
  tradeId: optional(text),
  requestId: optional(text),
};

/** Keeps only the listed fields, so nothing an owner adds later can pass through unreviewed. */
function pick(value: unknown, fields: Record<string, (value: unknown) => boolean>) {
  const row = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(fields).map(([name, valid]) => {
      if (!valid(row[name])) throw new Error(`Invalid owner field ${name}`);
      return [name, row[name] as string | number | null];
    }),
  );
}

/** Read-only. Each service owns its outbox; the gateway stores and retries nothing here. */
export class NotificationBacklogService implements NotificationBacklogReader {
  constructor(
    private readonly config: Pick<
      GatewayConfig,
      'oracleBaseUrl' | 'reconciliationBaseUrl' | 'indexerCoverageUrl' | 'indexerRequestTimeoutMs'
    >,
    private readonly orchestrator: Pick<DownstreamServiceOrchestrator, 'fetch'>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  getSummary(): Promise<NotificationOwnerSummary[]> {
    return Promise.all(
      NOTIFICATION_OWNERS.map(async (service): Promise<NotificationOwnerSummary> => {
        const empty = { service, observedAt: null, stats: null };
        if (!this.isConfigured(service)) return { ...empty, state: 'not_configured' };
        try {
          const { observedAt, stats } = await this.read(service, { limit: 1, offset: 0 });
          return { service, state: 'available', observedAt, stats };
        } catch {
          return { ...empty, state: 'unavailable' };
        }
      }),
    );
  }

  async getPage(
    service: NotificationOwner,
    page: { limit: number; offset: number },
  ): Promise<NotificationBacklogPage> {
    try {
      if (!this.isConfigured(service)) throw new Error('Not configured');
      return await this.read(service, page);
    } catch {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The notification backlog of this service is unavailable',
        { service },
      );
    }
  }

  private isConfigured(service: NotificationOwner): boolean {
    return Boolean(
      {
        oracle: this.config.oracleBaseUrl,
        reconciliation: this.config.reconciliationBaseUrl,
        indexer: this.config.indexerCoverageUrl,
      }[service],
    );
  }

  private async read(
    service: NotificationOwner,
    page: { limit: number; offset: number },
  ): Promise<NotificationBacklogPage> {
    const response = await this.request(service, page);
    if (!response.ok) throw new Error('Owner unavailable');
    const body = (await response.json()) as Record<string, unknown>;
    const pagination = body?.pagination as NotificationBacklogPage['pagination'] | undefined;
    if (
      body?.service !== service ||
      !time(body.observedAt) ||
      !Array.isArray(body.items) ||
      body.items.length > page.limit ||
      typeof pagination?.hasMore !== 'boolean'
    ) {
      throw new Error('Invalid owner response');
    }
    return {
      service,
      observedAt: String(body.observedAt),
      stats: pick(body.stats, STATS) as unknown as NotificationStats,
      items: body.items.map((item) => pick(item, ITEM)),
      pagination: { ...page, hasMore: pagination.hasMore },
    };
  }

  private request(
    service: NotificationOwner,
    page: { limit: number; offset: number },
  ): Promise<Response> {
    if (service === 'indexer') {
      const url = new URL(this.config.indexerCoverageUrl!);
      const path = url.pathname.replace(/\/coverage\/?$/, '/notifications');
      if (path === url.pathname) throw new Error('Invalid coverage URL');
      url.pathname = path;
      url.search = new URLSearchParams({
        limit: String(page.limit),
        offset: String(page.offset),
      }).toString();
      return this.fetcher(url, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.config.indexerRequestTimeoutMs),
      });
    }
    return this.orchestrator.fetch(service, {
      method: 'GET',
      path: service === 'oracle' ? '/api/oracle/notifications' : '/notifications',
      query: page,
      readOnly: true,
      authenticated: service === 'oracle',
      operation: `${service}:notifications`,
    });
  }
}
