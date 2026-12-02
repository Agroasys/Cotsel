/** SPDX-License-Identifier: Apache-2.0 */
import {
  ACCESS_AUDIT_REFERENCE_TYPES,
  type AccessAuditReferenceType,
  type ListAccessLogInput,
} from '../core/accessLogStore';
import { decodeAccessLogCursor } from '../core/accessLogQuery';
import { GatewayError } from '../errors';

function invalid(message: string): never {
  throw new GatewayError(400, 'VALIDATION_ERROR', message);
}
function optionalString(raw: unknown, name: string, max = 256): string | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'string' ||
    !raw.trim() ||
    raw.trim().length > max ||
    /[\u0000-\u001f]/.test(raw)
  ) {
    invalid(`Query parameter '${name}' must be a non-empty string of at most ${max} characters`);
  }
  return raw.trim();
}
export function parseAccessLogQuery(
  query: Record<string, unknown>,
  exportMode = false,
): ListAccessLogInput {
  const maxLimit = exportMode ? 1000 : 200;
  const limitRaw = query.limit;
  const limit =
    limitRaw === undefined
      ? exportMode
        ? 1000
        : 50
      : typeof limitRaw === 'string' && /^\d+$/.test(limitRaw)
        ? Number(limitRaw)
        : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    invalid(`Query parameter 'limit' must be between 1 and ${maxLimit}`);
  const input: ListAccessLogInput = {
    eventType: optionalString(query.eventType, 'eventType', 128),
    outcome: optionalString(query.outcome, 'outcome', 64),
    actorUserId: optionalString(query.actorUserId, 'actorUserId'),
    contextType: optionalString(query.contextType, 'contextType', 64),
    contextId: optionalString(query.contextId, 'contextId'),
    referenceType: optionalString(query.referenceType, 'referenceType', 64) as
      AccessAuditReferenceType | undefined,
    reference: optionalString(query.reference, 'reference'),
    cursor: optionalString(query.cursor, 'cursor', 2048),
    limit,
  };
  if (Boolean(input.contextType) !== Boolean(input.contextId))
    invalid('contextType and contextId must be supplied together');
  if (Boolean(input.referenceType) !== Boolean(input.reference))
    invalid('referenceType and reference must be supplied together');
  if (input.referenceType && !ACCESS_AUDIT_REFERENCE_TYPES.includes(input.referenceType))
    invalid('referenceType is invalid');
  if (input.cursor) {
    try {
      decodeAccessLogCursor(input.cursor, input);
    } catch {
      invalid("Query parameter 'cursor' is invalid for this scope");
    }
  }
  return input;
}
