/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';
import { createPaymentPermitClient } from '../src/order-v2/payment-permits';

const row = { request_id: 'command:1', order_instruction_digest: id('payment') };
const config = { gatewayUrl: 'http://gateway.internal', apiKey: 'oracle', apiSecret: 'secret' };
const ask = (answer: () => Promise<Response>, given: typeof config | undefined = config) => {
  const send = jest.fn(answer);
  return { send, result: createPaymentPermitClient(given, send as never)(row, false) };
};
const reply =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });

describe('the permit for an order payment', () => {
  test('asks the Gateway with its own key about exactly this payment', async () => {
    const { send, result } = ask(reply({ data: { allowed: true } }));
    await expect(result).resolves.toBeUndefined();
    const [url, request] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'http://gateway.internal/api/dashboard-gateway/v1/settlement/order-v2/payment-permits',
    );
    expect(JSON.parse(String(request.body))).toEqual({
      requestId: 'command:1',
      instructionDigest: id('payment'),
      signed: false,
    });
    expect(request.headers).toMatchObject({ 'X-Api-Key': 'oracle' });
  });

  test('a recorded dispute refuses it', async () => {
    await expect(ask(reply({ data: { allowed: false } })).result).rejects.toThrow('is recorded');
  });

  test.each([
    ['no answer', () => Promise.reject(new Error('timeout'))],
    ['an error', reply({ data: { allowed: true } }, 503)],
    ['an answer without a decision', reply({ data: {} })],
    ['a decision that is not a boolean', reply({ data: { allowed: 'true' } })],
    ['no content', reply(null)],
  ])('%s refuses it', async (_name, answer) => {
    await expect(ask(answer).result).rejects.toThrow('no clear answer');
  });

  test('without a configured Gateway nothing is paid', async () => {
    await expect(createPaymentPermitClient(undefined)(row, false)).rejects.toThrow('no Gateway');
  });

  describe('the settings of the Gateway', () => {
    const required = {
      PORT: '3001',
      API_KEY: 'fixture',
      HMAC_SECRET: 'fixture',
      RPC_URL: 'http://127.0.0.1:1',
      CHAIN_ID: '31337',
      ESCROW_ADDRESS: `0x${'9'.repeat(40)}`,
      USDC_ADDRESS: `0x${'8'.repeat(40)}`,
      ORACLE_PRIVATE_KEY: id('synthetic settings signer'),
      DB_HOST: '127.0.0.1',
      DB_PORT: '5432',
      DB_NAME: 'fixture',
      DB_USER: 'fixture',
      DB_PASSWORD: 'fixture',
      INDEXER_GRAPHQL_URL: 'http://127.0.0.1:1/graphql',
    };
    const all = {
      ORACLE_GATEWAY_BASE_URL: 'http://gateway.internal/',
      ORACLE_GATEWAY_API_KEY: 'oracle',
      ORACLE_GATEWAY_API_SECRET: 'secret',
    };
    const load = async (given: Partial<typeof all>) => {
      const before = process.env;
      process.env = { NODE_ENV: 'test', PATH: before.PATH, ...required, ...given };
      try {
        jest.resetModules();
        return (await import('../src/config')).config.orderPaymentPermits;
      } finally {
        process.env = before;
      }
    };

    test('are all set or all absent', async () => {
      expect(await load({})).toBeUndefined();
      expect(await load(all)).toEqual(config);
      for (const name of Object.keys(all))
        await expect(load({ ...all, [name]: '' })).rejects.toThrow('must be set together');
    });
  });
});
