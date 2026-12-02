/** SPDX-License-Identifier: Apache-2.0 */
import type { Request } from 'express';
import type { AccessLogReader, AccessLogListEnvelope } from './accessLogService';
import type { AccessLogEntry, ListAccessLogInput } from './accessLogStore';
import type { GatewayPrincipal } from '../middleware/auth';
import type { RequestContext } from '../middleware/requestContext';

export interface AccessLogExportEnvelope extends AccessLogListEnvelope {
  truncated: boolean;
  exportAuditReference: { type: 'access_log'; reference: string };
}

/** Bounded owner reads retain the same scope and cursor ordering as list requests. */
export async function exportAccessLogs(
  service: AccessLogReader,
  input: ListAccessLogInput,
  principal: GatewayPrincipal,
  requestContext: RequestContext,
  request: Request,
): Promise<AccessLogExportEnvelope> {
  const items: AccessLogEntry[] = [];
  let cursor = input.cursor;
  let page: AccessLogListEnvelope;
  do {
    page = await service.list({
      ...input,
      cursor,
      limit: Math.min(200, input.limit - items.length),
    });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && items.length < input.limit);

  // Persist evidence before exposing the export. A storage error fails the request.
  const audit = await service.record(
    {
      eventType: 'access_log.exported',
      surface: '/settings/audit',
      outcome: 'allowed',
      auditReferences: [],
      metadata: {
        ...(input.contextType
          ? { contextType: input.contextType, contextId: input.contextId }
          : {}),
        filters: {
          eventType: input.eventType ?? null,
          outcome: input.outcome ?? null,
          actorUserId: input.actorUserId ?? null,
          contextType: input.contextType ?? null,
          contextId: input.contextId ?? null,
          referenceType: input.referenceType ?? null,
          reference: input.reference ?? null,
        },
        recordCount: items.length,
        truncated: Boolean(cursor),
      },
    },
    principal,
    requestContext,
    request,
  );
  return {
    items,
    nextCursor: cursor ?? null,
    freshness: { ...page.freshness, sourceFreshAt: items[0]?.createdAt ?? null },
    truncated: Boolean(cursor),
    exportAuditReference: { type: 'access_log', reference: audit.entryId },
  };
}
