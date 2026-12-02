/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { GatewayError } from '../errors';

export const TRADE_REGISTRY_STATUSES = [
  'ALL',
  'ACTIVE',
  'PAUSED',
  'COMPLETED',
  'DISPUTED',
] as const;
export const TRADE_REGISTRY_SORTS = ['CREATED_DESC', 'AMOUNT_ASC', 'AMOUNT_DESC'] as const;

export interface TradeRegistryFilters {
  search?: string;
  status?: (typeof TRADE_REGISTRY_STATUSES)[number];
  sort?: (typeof TRADE_REGISTRY_SORTS)[number];
}

export interface TradeRegistryPagination {
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
}

function invalid(name: string, detail: string): never {
  throw new GatewayError(400, 'VALIDATION_ERROR', `Query parameter '${name}' ${detail}`);
}

function readEnum<T extends string>(
  raw: unknown,
  name: string,
  values: readonly T[],
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !values.includes(raw as T)) {
    invalid(name, `must be one of ${values.join(', ')}`);
  }
  return raw as T;
}

function normalizeFilters(input: Record<string, unknown>): Required<TradeRegistryFilters> {
  if (input.search !== undefined && typeof input.search !== 'string') {
    invalid('search', 'must be a string');
  }
  const search = (input.search ?? '').trim();
  if (search.length > 200 || /[\u0000-\u001f\u007f]/u.test(search)) {
    invalid('search', 'must contain at most 200 characters without control characters');
  }
  return {
    search,
    status: readEnum(input.status, 'status', TRADE_REGISTRY_STATUSES, 'ALL'),
    sort: readEnum(input.sort, 'sort', TRADE_REGISTRY_SORTS, 'CREATED_DESC'),
  };
}

function validateBounds(limit: number, offset: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    invalid('limit', 'must be between 1 and 200');
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2_147_483_647) {
    invalid('offset', 'must be an integer between 0 and 2147483647');
  }
}

export function parseTradeRegistryQuery(input: Record<string, unknown>) {
  for (const name of ['limit', 'offset']) {
    if (
      input[name] !== undefined &&
      (typeof input[name] !== 'string' || !/^\d+$/.test(input[name]))
    ) {
      invalid(name, 'must be an integer');
    }
  }
  const limit = input.limit === undefined ? 100 : Number(input.limit);
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  validateBounds(limit, offset);
  return { limit, offset, ...normalizeFilters(input) };
}

export function buildTradeRegistryVariables(
  limit: number,
  offset: number,
  filters: TradeRegistryFilters = {},
): Record<string, unknown> {
  validateBounds(limit, offset);
  const { search, status, sort } = normalizeFilters({ ...filters });
  const conditions: Record<string, unknown>[] = [];
  if (search) {
    conditions.push({
      OR: [
        { tradeId_containsInsensitive: search },
        { buyer_containsInsensitive: search },
        { supplier_containsInsensitive: search },
      ],
    });
  }
  switch (status) {
    case 'ACTIVE':
      conditions.push({
        paused_eq: false,
        status_in: ['LOCKED', 'IN_TRANSIT', 'ARRIVAL_CONFIRMED'],
      });
      break;
    case 'PAUSED':
      conditions.push({ paused_eq: true });
      break;
    case 'COMPLETED':
      conditions.push({ status_eq: 'CLOSED' });
      break;
    case 'DISPUTED':
      conditions.push({ status_eq: 'FROZEN' });
      break;
  }
  const primaryOrder =
    sort === 'CREATED_DESC'
      ? 'createdAt_DESC'
      : sort === 'AMOUNT_ASC'
        ? 'totalAmountLocked_ASC'
        : 'totalAmountLocked_DESC';
  return {
    limit: limit + 1,
    offset,
    orderBy: [primaryOrder, 'tradeId_ASC'],
    where: conditions.length ? { AND: conditions } : {},
  };
}
