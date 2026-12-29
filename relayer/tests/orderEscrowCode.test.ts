/** SPDX-License-Identifier: Apache-2.0 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { createServiceAuthHeaders } from '@agroasys/sdk';
import { createInMemoryNonceStore } from '@agroasys/shared-auth';
import { keccak256 } from 'ethers';
import { createRelayerApp } from '../src/app';
import { createOrderEscrowCodeCheck } from '../src/orderEscrowCode';
import { createRelayerReadinessCheck } from '../src/readiness';
import {
  buildSigningRequest,
  createTestSigningRequestLedger,
  relayerWallet,
  serviceAuthSecret,
} from './helpers';
import { acceptance, config as base, now, open, request } from './helpers/orderV2Requests';

const REVIEWED = '0x6001';
const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );

/** A real HTTP node that this test controls, in front of the real relayer application. */
describe('the code behind the order escrow of version 2', () => {
  const servers: Server[] = [];
  const node = { code: REVIEWED, chainId: base.chainId, down: false, asked: 0 };
  let relayerUrl: string;
  let signTransaction: jest.Mock;
  let begin: jest.SpyInstance;
  let time: number;

  const post = async (body: object, route: 'sign' | 'check') => {
    const path = `/api/signers/gasless-relayer/${route}-transaction`;
    const text = JSON.stringify(body);
    const response = await fetch(`${relayerUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...createServiceAuthHeaders({
          apiKey: 'gateway',
          apiSecret: serviceAuthSecret,
          method: 'POST',
          path,
          body: text,
        }),
      },
      body: text,
    });
    const { code } = (await response.json()) as { code?: string };
    return [response.status, code];
  };
  const escrowReadiness = async () => {
    const response = await fetch(`${relayerUrl}/api/relayer/ready`);
    const { dependencies } = (await response.json()) as {
      dependencies: { name: string }[];
    };
    return [response.status, dependencies.find(({ name }) => name === 'order-escrow-v2')];
  };

  beforeEach(async () => {
    Object.assign(node, { code: REVIEWED, chainId: base.chainId, down: false, asked: 0 });
    time = now.getTime();
    const chain = createServer((incoming, response) => {
      let body = '';
      incoming.on('data', (part) => (body += part));
      incoming.on('end', () => {
        if (node.down) return void response.writeHead(503).end();
        const parsed = JSON.parse(body) as { id: number; method: string }[] | { id: number };
        const calls = (Array.isArray(parsed) ? parsed : [parsed]) as {
          id: number;
          method: string;
        }[];
        const answers = calls.map(({ id, method }) => {
          if (method === 'eth_getCode') node.asked += 1;
          return {
            jsonrpc: '2.0',
            id,
            result: method === 'eth_getCode' ? node.code : `0x${node.chainId.toString(16)}`,
          };
        });
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
      });
    });
    const config = {
      ...base,
      orderEscrowV2: {
        ...base.orderEscrowV2,
        codehash: keccak256(REVIEWED),
        rpcUrl: await listen(chain),
      },
    };
    const orderEscrowCode = createOrderEscrowCodeCheck(config, undefined, () => time)!;
    const ledger = createTestSigningRequestLedger();
    begin = jest.spyOn(ledger, 'begin');
    signTransaction = jest.fn(async ({ transaction }) =>
      relayerWallet.signTransaction({
        ...{ chainId: transaction.chainId, to: transaction.to, data: transaction.data },
        ...{ value: 0n, nonce: transaction.nonce, gasLimit: transaction.gasLimit, type: 2 },
        maxFeePerGas: transaction.maxFeePerGasWei,
        maxPriorityFeePerGas: transaction.maxPriorityFeePerGasWei,
      }),
    );
    const app = createRelayerApp(config, {
      signer: { getAddress: async () => relayerWallet.address, signTransaction },
      authNonceStore: createInMemoryNonceStore(),
      signingRequests: ledger,
      now: () => new Date(time),
      orderExecution: open,
      orderEscrowCode,
      readinessCheck: createRelayerReadinessCheck({
        signerProbe: async () => {},
        ledgerProbe: async () => {},
        orderEscrowProbe: () => orderEscrowCode(0),
      }),
    });
    const relayer = createServer(app);
    relayerUrl = await listen(relayer);
    servers.push(chain, relayer);
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('signs for the reviewed contract', async () => {
    const order = request(await acceptance());
    expect(await post(order, 'check')).toEqual([200, undefined]);
    expect(await post(order, 'sign')).toEqual([200, undefined]);
    expect(await escrowReadiness()).toEqual([200, expect.objectContaining({ status: 'ok' })]);
  });

  test.each([
    ['other code', { code: '0x6002' }, [403, 'SIGNING_POLICY_REJECTED'], 'mismatch'],
    ['no code', { code: '0x' }, [403, 'SIGNING_POLICY_REJECTED'], 'mismatch'],
    ['a node of another chain', { chainId: 1 }, [503, 'CHAIN_UNAVAILABLE'], 'failed'],
    ['a node that is down', { down: true }, [503, 'CHAIN_UNAVAILABLE'], 'failed'],
  ])('signs nothing with %s, and takes no request', async (_name, change, answer, reason) => {
    Object.assign(node, change);
    const order = request(await acceptance());
    expect(await post(order, 'check')).toEqual(answer);
    expect(await post(order, 'sign')).toEqual(answer);
    expect(begin).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
    // Version 1 does not need this contract, so the relayer stays ready and still signs for it.
    expect(await escrowReadiness()).toEqual([
      200,
      { name: 'order-escrow-v2', required: false, status: 'unavailable', reason },
    ]);
    expect(await post(buildSigningRequest(), 'sign')).toEqual([200, undefined]);
  });

  test('an outage between the check and the signature does not strand the nonce', async () => {
    const order = request(await acceptance());
    expect(await post(order, 'check')).toEqual([200, undefined]);
    node.down = true;
    time += 60_000;
    expect(await post(order, 'sign')).toEqual([200, undefined]);
    // A new check always asks the node, and a signature long after it does too.
    expect(await post(order, 'check')).toEqual([503, 'CHAIN_UNAVAILABLE']);
    time += 60_000;
    expect(await post(order, 'sign')).toEqual([503, 'CHAIN_UNAVAILABLE']);
  });
});
