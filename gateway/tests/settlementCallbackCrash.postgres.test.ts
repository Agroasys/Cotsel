/** SPDX-License-Identifier: Apache-2.0 */
import { fork } from 'node:child_process';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { SettlementService } from '../src/core/settlementService';
import { SettlementCallbackDispatcher } from '../src/core/settlementCallbackDispatcher';
import { createServiceAuthHeaders } from '../src/core/serviceAuth';
import { makeDurableTrade } from './helpers/durableCreateTradeFixture';
import { config } from './helpers/gaslessManagedSignerFixtures';
import {
  createUserActionEnginePostgres,
  testPostgresPort,
} from './helpers/userActionEnginePostgres';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('callback sender process recovery', () => {
  test('a killed sender after receiver acknowledgement retries the frozen authenticated event', async () => {
    const database = await createUserActionEnginePostgres();
    const requests: Array<{ body: string; headers: IncomingHttpHeaders }> = [];
    const applied = new Set<string>();
    const receiver = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      requests.push({ body, headers: request.headers });
      applied.add(JSON.parse(body).eventId);
      response.writeHead(202).end();
    });
    let child: ReturnType<typeof fork> | undefined;
    try {
      await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
      const address = receiver.address() as { port: number };
      const callbackUrl = `http://127.0.0.1:${address.port}/callback`;
      const callbackConfig = {
        ...config,
        settlementCallbackEnabled: true,
        settlementCallbackUrl: callbackUrl,
        settlementCallbackApiKey: 'fixture-key',
        settlementCallbackApiSecret: 'fixture-secret',
      };
      const store = createPostgresSettlementStore(database.runtime!);
      const service = new SettlementService(callbackConfig, store);
      const input = await makeDurableTrade(database.runtime!);
      const { event, callbackDelivery } = await service.recordExecutionEvent({
        handoffId: input.handoffId,
        eventType: 'accepted',
        executionStatus: 'accepted',
        reconciliationStatus: 'pending',
        observedAt: new Date().toISOString(),
        requestId: input.requestId,
      });
      child = fork(
        path.join(__dirname, 'helpers/durableCreateTradeWorker.cjs'),
        [database.name, String(testPostgresPort()), 'callback_acknowledgement', callbackUrl],
        {
          cwd: path.resolve(__dirname, '..'),
          env: { ...process.env, TS_NODE_PROJECT: path.resolve(__dirname, '../tsconfig.json') },
          execArgv: [],
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      const sender = child;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Sender did not reach acknowledgement')),
          10_000,
        );
        sender.once('message', (message) => {
          clearTimeout(timeout);
          if ((message as { boundary?: string }).boundary === 'callback_acknowledgement') resolve();
          else reject(new Error('Sender failed before acknowledgement'));
        });
        sender.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        sender.once('exit', () => {
          clearTimeout(timeout);
          reject(new Error('Sender exited early'));
        });
      });
      expect(requests).toHaveLength(1);
      expect(await store.getCallbackDelivery(callbackDelivery.deliveryId)).toMatchObject({
        status: 'delivering',
        attemptCount: 1,
      });
      const killed = new Promise<void>((resolve) => sender.once('exit', () => resolve()));
      sender.kill('SIGKILL');
      await killed;

      await new SettlementCallbackDispatcher(callbackConfig, store, {
        now: () => new Date('2100-01-01T00:00:30.000Z'),
      }).processDueDeliveries();
      expect(requests).toHaveLength(2);
      expect(requests[1].body).toBe(requests[0].body);
      expect([...applied]).toEqual([event.eventId]);
      expect(requests[0].headers['x-nonce']).not.toBe(requests[1].headers['x-nonce']);
      for (const request of requests) {
        const expected = createServiceAuthHeaders({
          apiKey: 'fixture-key',
          apiSecret: 'fixture-secret',
          method: 'POST',
          path: '/callback',
          body: request.body,
          timestamp: Number(request.headers['x-timestamp']),
          nonce: String(request.headers['x-nonce']),
        });
        expect(request.headers['x-api-key']).toBe(expected['X-Api-Key']);
        expect(request.headers['x-signature']).toBe(expected['X-Signature']);
        expect(request.headers['x-request-id']).toBe(callbackDelivery.requestId);
      }
      expect(await store.getCallbackDelivery(callbackDelivery.deliveryId)).toMatchObject({
        status: 'delivered',
        attemptCount: 2,
        eventId: event.eventId,
      });
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await stopped;
      }
      receiver.closeAllConnections();
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
      await database.close();
    }
  }, 30_000);
});
