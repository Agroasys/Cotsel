/** SPDX-License-Identifier: Apache-2.0 */
import type { Server } from 'node:http';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGatewayShutdown } from '../src/serverShutdown';

it('closes HTTP intake before draining commands and dependencies once', async () => {
  const order: string[] = [];
  const exit = jest.fn();
  const shutdown = createGatewayShutdown({
    server: {
      close: (callback: () => void) => {
        order.push('http');
        callback();
      },
      closeAllConnections: jest.fn(),
    } as unknown as Server,
    stopBackground: () => {
      order.push('background');
    },
    stopCommands: async () => {
      order.push('commands');
    },
    closeDependencies: async () => {
      order.push('dependencies');
    },
    exit,
  });
  await shutdown('SIGTERM');
  await shutdown('SIGTERM');
  expect(order).toEqual(['http', 'background', 'commands', 'dependencies']);
  expect(exit.mock.calls).toEqual([[0]]);
});

it('waits for an active HTTP response before closing dependencies', async () => {
  let finishRequest!: () => void;
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  const server = createServer((_req, res) => {
    finishRequest = () => res.end('finished');
    requestStarted();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const response = new Promise<string>((resolve, reject) => {
    get(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve(body));
      res.on('error', reject);
    }).on('error', reject);
  });
  await started;
  const closeDependencies = jest.fn(async () => {});
  const exit = jest.fn();
  const shutdown = createGatewayShutdown({
    server,
    stopBackground: jest.fn(),
    stopCommands: async () => {},
    closeDependencies,
    exit,
  });
  const draining = shutdown('SIGTERM');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(closeDependencies).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  finishRequest();
  expect(await response).toBe('finished');
  await draining;
  expect(closeDependencies).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
});

it('terminates an indefinitely stalled drain without treating signing as safe to retry', async () => {
  jest.useFakeTimers();
  try {
    const closeAllConnections = jest.fn();
    const exit = jest.fn();
    const closeDependencies = jest.fn();
    const shutdown = createGatewayShutdown({
      server: { close: jest.fn(), closeAllConnections } as unknown as Server,
      stopBackground: jest.fn(),
      stopCommands: () => new Promise(() => {}),
      closeDependencies,
      timeoutMs: 20,
      exit,
    });
    void shutdown('SIGTERM');
    await jest.advanceTimersByTimeAsync(20);
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(closeDependencies).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
