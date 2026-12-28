import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HELD_ORDER_EXECUTION } from '@agroasys/sdk';
import { OrderActionController } from '../src/order-v2/order-routes';
import { startOracle } from '../src/bootstrap';

jest.mock('../src/bootstrap', () => ({ startOracle: jest.fn() }));
jest.mock('../src/database/connection', () => ({ pool: {} }));

describe('order escrow V2 stays held', () => {
  let server: Server | undefined;
  afterEach(() => new Promise((resolve) => (server ? server.close(resolve) : resolve(null))));

  const call = async (controller: OrderActionController, body: object) => {
    const app = express().use(express.json());
    app.post('/actions', (req, res) => controller.execute(req, res));
    app.post('/status', (req, res) => controller.observe(req, res));
    app.post('/approve', (req, res) => controller.approve(req, res, 'order_v2:key', 'reviewer'));
    const listening = app.listen(0, '127.0.0.1');
    server = listening;
    await new Promise((resolve) => listening.once('listening', resolve));
    const { port } = listening.address() as AddressInfo;
    return Promise.all(
      ['actions', 'status', 'approve'].map(async (route) => {
        const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as object };
      }),
    );
  };

  test('the service entry point starts with the held gate, whatever the environment says', async () => {
    process.env.ORDER_EXECUTION_ENABLED = 'true';
    await import('../src/server');
    delete process.env.ORDER_EXECUTION_ENABLED;
    expect(startOracle).toHaveBeenCalledTimes(1);
    expect(startOracle).toHaveBeenCalledWith(HELD_ORDER_EXECUTION);
  });

  test('a configured deployment still refuses to execute or approve', async () => {
    const service = {
      execute: jest.fn(),
      observe: jest.fn(),
      approve: jest.fn(),
      reject: jest.fn(),
    };
    const controller = new OrderActionController(service as never, HELD_ORDER_EXECUTION);
    for (const answer of await call(controller, { requestId: 'one', instruction: {} }))
      expect(answer).toMatchObject({ status: 409, body: { error: 'ORDER_EXECUTION_HELD' } });
    expect(service.execute).not.toHaveBeenCalled();
    expect(service.observe).not.toHaveBeenCalled();
    expect(service.approve).not.toHaveBeenCalled();
  });

  test('an open gate without a deployment is unavailable, not permitted', async () => {
    const controller = new OrderActionController(null, { assertEnabled: () => undefined });
    const [answer] = await call(controller, { requestId: 'one', instruction: {} });
    expect(answer.status).toBe(503);
  });
});
