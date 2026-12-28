/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';

export function parseIntegerQuery(
  value: unknown,
  name: string,
  { fallback, min, max }: { fallback: number; min: number; max: number },
): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new GatewayError(400, 'VALIDATION_ERROR', `Invalid ${name}`);
  return parsed;
}

export function parsePageQuery(
  query: Record<string, unknown>,
  max = 200,
): { limit: number; offset: number } {
  return {
    limit: parseIntegerQuery(query.limit, 'limit', { fallback: 50, min: 1, max }),
    offset: parseIntegerQuery(query.offset, 'offset', { fallback: 0, min: 0, max: 1_000_000 }),
  };
}
