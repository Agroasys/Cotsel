/** SPDX-License-Identifier: Apache-2.0 */
import type { Request } from 'express';
import { exportAccessLogs } from '../src/core/accessLogExport';
import { AccessLogService } from '../src/core/accessLogService';
import { createInMemoryAccessLogStore, type AccessLogEntry } from '../src/core/accessLogStore';
import { decodeAccessLogCursor, encodeAccessLogCursor } from '../src/core/accessLogQuery';
import { parseAccessLogQuery } from '../src/routes/accessLogQuery';
import type { GatewayPrincipal } from '../src/middleware/auth';

function entry(id: number, contextId = 'trade-1'): AccessLogEntry {
  return {
    entryId: `entry-${String(id).padStart(4, '0')}`,
    eventType: 'trade.viewed',
    surface: '/trades',
    outcome: 'allowed',
    actor: {
      userId: 'admin-1',
      walletAddress: null,
      role: 'admin',
      sessionFingerprint: 'sha256:fixture',
      sessionDisplay: '[REDACTED]',
    },
    network: { ipFingerprint: null, ipDisplay: '[REDACTED]', userAgent: null },
    request: {
      requestId: `req-${id}`,
      correlationId: 'incident-1',
      method: 'GET',
      route: '/trades',
    },
    auditReferences: [{ type: 'settlement_handoff', reference: contextId }],
    metadata: { contextType: 'trade', contextId },
    createdAt: '2026-12-02T10:00:00.000Z',
  };
}
const principal = {
  session: { userId: 'admin-1', walletAddress: null, role: 'admin' },
  sessionReference: 'sha256:fixture',
} as GatewayPrincipal;
const request = {
  method: 'GET',
  originalUrl: '/access-logs/export',
  ip: '127.0.0.1',
  get: () => undefined,
} as unknown as Request;
const context = { requestId: 'export-req', correlationId: 'incident-1', startedAtMs: 0 };

describe('scoped access-log queries', () => {
  test('filters exact context and reference before stable pagination', async () => {
    const store = createInMemoryAccessLogStore([
      entry(1),
      entry(2, 'trade-10'),
      entry(3),
      entry(4, 'trade-10'),
      entry(5),
    ]);
    const input = {
      contextType: 'trade',
      contextId: 'trade-1',
      referenceType: 'settlement_handoff' as const,
      reference: 'trade-1',
      limit: 2,
    };
    const first = await store.list(input);
    expect(first.items.map((item) => item.entryId)).toEqual(['entry-0005', 'entry-0003']);
    const second = await store.list({ ...input, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.entryId)).toEqual(['entry-0001']);
    expect(second.nextCursor).toBeNull();
    await expect(
      store.list({ ...input, contextId: 'trade-10', cursor: first.nextCursor! }),
    ).rejects.toThrow(/filters/);
    const changedLimit = await store.list({ ...input, limit: 1, cursor: first.nextCursor! });
    expect(changedLimit.items[0].entryId).toBe('entry-0001');
  });

  test('rejects invalid cursor shapes and preserves unfiltered legacy continuation', () => {
    const valid = { createdAt: '2026-12-02T10:00:00.000Z', entryId: 'entry-1' };
    expect(decodeAccessLogCursor(encodeAccessLogCursor(valid), { limit: 50 })).toEqual(valid);
    expect(() =>
      decodeAccessLogCursor(encodeAccessLogCursor(valid), {
        limit: 50,
        contextId: 'trade-1',
        contextType: 'trade',
      }),
    ).toThrow(/filters/);
    for (const value of [
      null,
      [],
      { ...valid, entryId: 7 },
      { ...valid, createdAt: 'today' },
      { ...valid, scope: 'bad' },
      { ...valid, createdAt: '2026-02-30T10:00:00.000Z' },
    ]) {
      expect(() =>
        decodeAccessLogCursor(Buffer.from(JSON.stringify(value)).toString('base64url')),
      ).toThrow();
    }
    expect(() => decodeAccessLogCursor('!!')).toThrow();
  });

  test.each([
    { contextId: ['trade-1'] },
    { referenceType: 'external' },
    { contextId: 'one', contextType: 'trade', limit: '1001' },
    { actorUserId: 'a'.repeat(257) },
    { cursor: 'a'.repeat(2049) },
  ])('rejects malformed queries %j', (query) => {
    expect(() => parseAccessLogQuery(query)).toThrow();
  });

  test('exports in bounded batches with the same scope and explicit continuation', async () => {
    const store = createInMemoryAccessLogStore(Array.from({ length: 1205 }, (_, id) => entry(id)));
    const service = new AccessLogService(
      store,
      () => new Date('2026-12-02T11:00:00.000Z'),
      () => `export-audit-${Math.random()}`,
    );
    const list = jest.spyOn(service, 'list');
    const first = await exportAccessLogs(
      service,
      { limit: 1000, contextType: 'trade', contextId: 'trade-1' },
      principal,
      context,
      request,
    );
    expect(first.items).toHaveLength(1000);
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    expect(list).toHaveBeenCalledTimes(5);
    expect(
      list.mock.calls.every(([query]) => query.limit <= 200 && query.contextId === 'trade-1'),
    ).toBe(true);
    const audit = await service.get(first.exportAuditReference.reference);
    expect(audit.item.request.requestId).toBe('export-req');
    expect(audit.item.actor.sessionDisplay).not.toBe(principal.sessionReference);
    const second = await exportAccessLogs(
      service,
      { limit: 1000, contextType: 'trade', contextId: 'trade-1', cursor: first.nextCursor! },
      principal,
      context,
      request,
    );
    expect(second.items).toHaveLength(205);
    expect(second.truncated).toBe(false);
    expect(new Set([...first.items, ...second.items].map((item) => item.entryId)).size).toBe(1205);
  });

  test('fails export when reads or durable audit storage fails', async () => {
    const service = new AccessLogService(createInMemoryAccessLogStore([entry(1)]));
    jest.spyOn(service, 'record').mockRejectedValue(new Error('audit unavailable'));
    await expect(
      exportAccessLogs(service, { limit: 10 }, principal, context, request),
    ).rejects.toThrow('audit unavailable');
    jest.spyOn(service, 'list').mockRejectedValue(new Error('read unavailable'));
    await expect(
      exportAccessLogs(service, { limit: 10 }, principal, context, request),
    ).rejects.toThrow('read unavailable');
  });
});
