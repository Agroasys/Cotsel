import type { NotificationDispatcher } from './dispatcher';
import type { UndeliveredNotification, OutboxStats } from './outbox';

export interface NotificationBacklog {
  service: string;
  observedAt: string;
  stats: OutboxStats;
  items: UndeliveredNotification[];
  pagination: { limit: number; offset: number; hasMore: boolean };
}

function boundedInteger(raw: string | null, fallback: number, min: number, max: number) {
  if (raw === null) return fallback;
  const value = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
  return value >= min && value <= max ? value : null;
}

/**
 * The read a service exposes on its private port. The outbox stays the owner's: this returns
 * delivery evidence only, never the alert text, its metadata or a webhook address.
 */
export async function readNotificationBacklog(
  service: string,
  dispatcher: Pick<NotificationDispatcher, 'stats' | 'undelivered'>,
  search: URLSearchParams,
): Promise<{ status: number; body: NotificationBacklog | { error: string } }> {
  const limit = boundedInteger(search.get('limit'), 50, 1, 200);
  const offset = boundedInteger(search.get('offset'), 0, 0, 1_000_000);
  if (limit === null || offset === null) {
    return { status: 400, body: { error: 'invalid_page' } };
  }
  const [stats, rows] = await Promise.all([
    dispatcher.stats(),
    dispatcher.undelivered({ limit: limit + 1, offset }),
  ]);
  return {
    status: 200,
    body: {
      service,
      observedAt: new Date().toISOString(),
      stats,
      items: rows.slice(0, limit),
      pagination: { limit, offset, hasMore: rows.length > limit },
    },
  };
}
