import type { Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { createRouter } from '../src/api/routes';
import { consumeHmacNonce } from '../src/database/queries';
import { oracleRateLimitPolicy } from '../src/httpSecurity';
import { createRawBodyJsonParser, errorHandler } from '../src/middleware/middleware';
import { generateRequestHash } from '../src/utils/crypto';

jest.mock('../src/config', () => ({
  config: { apiKey: 'test-api-key', hmacSecret: 'test-hmac-secret', hmacNonceTtlSeconds: 600 },
}));
jest.mock('../src/database/queries', () => ({ consumeHmacNonce: jest.fn() }));

const stats = { pending: 0, oldestPendingAgeMs: null, deadLetters: 0, awaitingEscalation: 0 };
const notifications = { stats: jest.fn(async () => stats), undelivered: jest.fn(async () => []) };

function signedHeaders() {
  const timestamp = Date.now().toString();
  return {
    authorization: 'Bearer test-api-key',
    'x-timestamp': timestamp,
    'x-signature': generateRequestHash(timestamp, '', 'test-hmac-secret'),
  };
}

describe('oracle notification backlog route', () => {
  let server: Server;
  let url: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.mocked(consumeHmacNonce).mockResolvedValue(true);
    const app = express();
    app.use(createRawBodyJsonParser());
    app.use('/api/oracle', createRouter({} as never, undefined, notifications));
    app.use(errorHandler);
    server = await new Promise((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/oracle/notifications`;
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  test('requires a signed service identity and a bounded page', async () => {
    expect((await fetch(url)).status).toBe(401);
    expect(notifications.undelivered).not.toHaveBeenCalled();
    expect((await fetch(`${url}?limit=500`, { headers: signedHeaders() })).status).toBe(400);

    const response = await fetch(`${url}?limit=10&offset=20`, { headers: signedHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ service: 'oracle', stats, items: [] });
    expect(notifications.undelivered).toHaveBeenCalledWith({ limit: 11, offset: 20 });
  });

  test('bounds both read routes before authentication without consuming the mutation budget', async () => {
    const triggers = url.replace('/notifications', '/triggers');
    const { limit } = oracleRateLimitPolicy({ path: '/notifications' })!.burst;
    for (let i = 0; i < limit; i++) {
      expect((await fetch(i % 2 ? triggers : url)).status).toBe(401);
    }
    const refused = await fetch(url, { headers: signedHeaders() });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await fetch(triggers)).status).toBe(429);
    expect(consumeHmacNonce).not.toHaveBeenCalled();
    expect(notifications.undelivered).not.toHaveBeenCalled();
    expect(
      (await fetch(url.replace('/notifications', '/redrive'), { method: 'POST' })).status,
    ).toBe(401);
  });

  test('operator reads do not share the settlement mutation budget', () => {
    expect(oracleRateLimitPolicy({ path: '/notifications' })?.name).toBe('operator_read');
    expect(oracleRateLimitPolicy({ path: '/triggers' })?.name).toBe('operator_read');
    expect(oracleRateLimitPolicy({ path: '/redrive' })?.name).toBe('mutation');
  });
});
