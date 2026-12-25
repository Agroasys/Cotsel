/** SPDX-License-Identifier: Apache-2.0 */
import express from 'express';
import { HELD_ORDER_EXECUTION } from '@agroasys/sdk';
import { id, Wallet } from 'ethers';
import { startOracle } from '../src/bootstrap';
import { Logger } from '../src/utils/logger';

const ESCROW = '0x0000000000000000000000000000000000000999';
const SIGNER = new Wallet(id('synthetic startup signer'));

jest.mock('../src/config', () => ({
  config: {
    port: 0,
    nodeEnv: 'test',
    rpcUrl: 'http://127.0.0.1:1',
    rpcFallbackUrls: [],
    rpcQuorum: 1,
    chainId: 31337,
    escrowAddress: '0x0000000000000000000000000000000000000999',
    usdcAddress: '0x0000000000000000000000000000000000000888',
    indexerGraphqlUrl: 'http://127.0.0.1:1/graphql',
    corsAllowedOrigins: [],
    rateLimitEnabled: false,
    notificationsEnabled: false,
    manualApprovalEnabled: false,
    oracleSignerCustodyMode: 'raw_private_key',
    get oraclePrivateKey() {
      return SIGNER.privateKey;
    },
  },
}));
jest.mock('../src/database/connection', () => ({
  pool: {},
  testConnection: jest.fn(),
  closeConnection: jest.fn(),
}));
jest.mock('@agroasys/sdk', () => ({
  ...jest.requireActual<object>('@agroasys/sdk'),
  assertRpcEndpointsReachable: jest.fn(),
}));
jest.mock('@agroasys/notifications', () => ({
  ...jest.requireActual<object>('@agroasys/notifications'),
  createServiceNotifications: () => ({ notifier: {}, dispatcher: { start: jest.fn() } }),
}));
jest.mock('../src/worker/confirmation-worker', () => ({
  ConfirmationWorker: jest.fn(() => ({ start: jest.fn() })),
}));

test('the startup log names the signer and the escrow separately', async () => {
  const info = jest.spyOn(Logger, 'info').mockImplementation();
  const failed = jest.spyOn(Logger, 'error').mockImplementation();
  const exit = jest.spyOn(process, 'exit').mockImplementation();
  jest.spyOn(process, 'on').mockReturnThis();
  jest
    .spyOn(express.application, 'listen')
    .mockImplementation(((_port: number, done: () => void) => done()) as never);
  await startOracle(HELD_ORDER_EXECUTION);
  expect(failed).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  const logged = new Map(info.mock.calls.map(([message, meta]) => [message, meta]));
  expect(logged.get('Oracle signer resolved')).toEqual({ oracleAddress: SIGNER.address });
  const started = logged.get('Oracle service started');
  expect(started).toMatchObject({ escrowAddress: ESCROW });
  expect(started).not.toHaveProperty('oracleAddress');
  jest.restoreAllMocks();
});
