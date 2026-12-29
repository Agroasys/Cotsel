/** SPDX-License-Identifier: Apache-2.0 */
import { GatewayError } from '../errors';
import type { TreasuryWorkflowAuditInput } from '../core/treasuryWorkflowService';

export interface TreasuryAuditPayload {
  audit?: {
    reason?: string;
    ticketRef?: string;
    evidenceReferences?: string[];
    metadata?: Record<string, unknown>;
  };
}

export function parseLimit(raw: unknown): number {
  if (raw === undefined) {
    return 50;
  }

  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', "Query parameter 'limit' must be an integer");
  }

  const limit = Number.parseInt(raw, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      "Query parameter 'limit' must be between 1 and 200",
    );
  }

  return limit;
}

export function parseOffset(raw: unknown): number {
  if (raw === undefined) {
    return 0;
  }

  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      "Query parameter 'offset' must be a non-negative integer",
    );
  }

  const offset = Number.parseInt(raw, 10);
  if (offset < 0) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      "Query parameter 'offset' must be a non-negative integer",
    );
  }

  return offset;
}

export function parsePositiveInt(raw: unknown, field: string): number {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1) {
      throw new GatewayError(400, 'VALIDATION_ERROR', `${field} must be a positive integer`);
    }

    return raw;
  }

  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} must be a positive integer`);
  }

  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(value) || value < 1) {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} must be a positive integer`);
  }

  return value;
}

/** One settlement version, or undefined for the whole period. */
export function parseSettlementScope(raw: unknown): 'V1' | 'V2' | undefined {
  if (raw === undefined || raw === 'V1' || raw === 'V2') return raw;
  throw new GatewayError(400, 'VALIDATION_ERROR', 'scope must be either V1 or V2');
}

export function parseObject(raw: unknown, field: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} must be an object`);
  }

  return raw as Record<string, unknown>;
}

export function parseOptionalRecord(
  raw: unknown,
  field: string,
): Record<string, unknown> | undefined {
  if (raw === undefined) {
    return undefined;
  }

  return parseObject(raw, field);
}

export function parseRequiredString(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} is required`);
  }

  return raw.trim();
}

export function parseOptionalString(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  if (typeof raw !== 'string') {
    throw new GatewayError(400, 'VALIDATION_ERROR', `${field} must be a string`);
  }

  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function parseAudit(raw: unknown, requireEvidence = false): TreasuryWorkflowAuditInput {
  const record = parseObject(raw, 'audit');
  const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
  const ticketRef = typeof record.ticketRef === 'string' ? record.ticketRef.trim() : '';
  const evidenceReferences = Array.isArray(record.evidenceReferences)
    ? record.evidenceReferences
    : undefined;

  if (reason.length < 8 || reason.length > 2000) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      'audit.reason must be between 8 and 2000 characters',
    );
  }

  if (ticketRef.length < 2 || ticketRef.length > 128) {
    throw new GatewayError(
      400,
      'VALIDATION_ERROR',
      'audit.ticketRef must be between 2 and 128 characters',
    );
  }

  if (requireEvidence && !evidenceReferences?.length) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'An audit evidence reference is required');
  }

  if (evidenceReferences) {
    if (evidenceReferences.length > 20) {
      throw new GatewayError(
        400,
        'VALIDATION_ERROR',
        'audit.evidenceReferences must contain at most 20 items',
      );
    }

    evidenceReferences.forEach((reference, index) => {
      if (
        typeof reference !== 'string' ||
        reference.trim().length < 3 ||
        reference.trim().length > 500
      ) {
        throw new GatewayError(
          400,
          'VALIDATION_ERROR',
          `audit.evidenceReferences[${index}] must be between 3 and 500 characters`,
        );
      }
    });
  }

  return {
    reason,
    ticketRef,
    evidenceReferences: evidenceReferences?.map((reference) => reference.trim()),
    metadata: parseOptionalRecord(record.metadata, 'audit.metadata'),
  };
}
