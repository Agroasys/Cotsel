/** SPDX-License-Identifier: Apache-2.0 */
import { createHash } from 'crypto';
import type { AccessLogCursor, AccessLogEntry, ListAccessLogInput } from './accessLogStore';

const scopeKeys = [
  'eventType',
  'outcome',
  'actorUserId',
  'contextType',
  'contextId',
  'referenceType',
  'reference',
] as const;

export function accessLogScopeDigest(input: ListAccessLogInput): string {
  return createHash('sha256')
    .update(JSON.stringify(scopeKeys.map((key) => input[key] ?? null)))
    .digest('hex');
}

export function encodeAccessLogCursor(cursor: AccessLogCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeAccessLogCursor(raw: string, input?: ListAccessLogInput): AccessLogCursor {
  if (raw.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new Error('Cursor encoding is invalid');
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) throw new Error('Cursor encoding is invalid');
  const parsed: unknown = JSON.parse(decoded.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Cursor must be an object');
  }
  const cursor = parsed as Record<string, unknown>;
  if (
    typeof cursor.createdAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cursor.createdAt) ||
    !Number.isFinite(Date.parse(cursor.createdAt)) ||
    new Date(cursor.createdAt).toISOString() !== cursor.createdAt
  ) {
    throw new Error('Cursor createdAt must be a UTC ISO timestamp');
  }
  if (
    typeof cursor.entryId !== 'string' ||
    cursor.entryId.length < 1 ||
    cursor.entryId.length > 256 ||
    /[\u0000-\u001f]/.test(cursor.entryId)
  ) {
    throw new Error('Cursor entryId is invalid');
  }
  if (
    cursor.scope !== undefined &&
    (typeof cursor.scope !== 'string' || !/^[a-f0-9]{64}$/.test(cursor.scope))
  ) {
    throw new Error('Cursor scope is invalid');
  }
  if (
    input &&
    (cursor.scope === undefined
      ? scopeKeys.some((key) => input[key] !== undefined)
      : cursor.scope !== accessLogScopeDigest(input))
  ) {
    throw new Error('Cursor does not match the requested filters');
  }
  return {
    createdAt: cursor.createdAt,
    entryId: cursor.entryId,
    ...(cursor.scope === undefined ? {} : { scope: cursor.scope }),
  };
}

export function nextAccessLogCursor(
  items: AccessLogEntry[],
  input: ListAccessLogInput,
): string | null {
  if (items.length <= input.limit) return null;
  const boundary = items[input.limit - 1];
  return encodeAccessLogCursor({
    createdAt: boundary.createdAt,
    entryId: boundary.entryId,
    scope: accessLogScopeDigest(input),
  });
}
