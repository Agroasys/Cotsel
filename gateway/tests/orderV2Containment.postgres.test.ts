/** SPDX-License-Identifier: Apache-2.0 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign } from 'node:crypto';
import { attestOrderContainment } from '@agroasys/shared-db/orderContainment';
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import { createOrderContainmentReader } from '../src/core/orderV2/orderContainment';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';
import { startManagedRelayer } from './helpers/localManagedRelayer';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const FINAL_TRANCHE = 40_000_000n;
const INCIDENT = { incidentReference: 'RECON-20261223-0A1B2C3D', state: 'CONTAINED' as const };
jest.setTimeout(90_000);

describe.each(['local key', 'managed relayer'])('an incident of an order, %s', (custody) => {
  const run = enabled ? test : test.skip;
  let fixture: OrderV2Fixture;
  let managed: Awaited<ReturnType<typeof startManagedRelayer>> | undefined;
  /** The orders that reconciliation stops now. */
  const stopped = new Set<string>();

  beforeEach(async () => {
    if (!enabled) return;
    fixture = await createOrderV2Fixture(
      undefined,
      custody === 'managed relayer'
        ? async (chain, database) => {
            managed = await startManagedRelayer(chain, database);
            return managed.signer;
          }
        : undefined,
    );
    fixture.dependencies.containment = async ({ orderKey }) =>
      stopped.has(orderKey) ? INCIDENT : null;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    stopped.clear();
    await managed?.close();
    managed = undefined;
    await fixture?.close();
  });

  const trade = ({ orderKey }: OrderFundingBindingV2) => fixture.chain.escrow.getTrade(orderKey);
  const isDisputed = async (binding: OrderFundingBindingV2) =>
    BigInt((await trade(binding)).disputeEvidence) !== 0n;

  run(
    'stops its payment before a nonce is taken, and not the payment of another order',
    async () => {
      const { actions, deliver, instruct, relayedTransactions, settle } = fixture;
      const [given, other] = [await deliver(), await deliver()];
      stopped.add(given.orderKey);
      const before = await relayedTransactions();
      const payment = await instruct(given, await actions.acceptance(given));
      expect(payment).toMatchObject({ state: 'waiting', transactionNonce: null });
      expect(await relayedTransactions()).toBe(before);
      await settle(await instruct(other, await actions.acceptance(other)));
      // The order pays after the incident is released, without a new signature of the buyer.
      stopped.clear();
      await settle(payment);
      expect((await trade(given)).remaining).toBe(0n);
    },
  );

  run('never stops a dispute of the same order', async () => {
    const { actions, deliver, instruct, settle } = fixture;
    const given = await deliver();
    stopped.add(given.orderKey);
    await settle(await instruct(given, await actions.dispute(given)));
    expect(await isDisputed(given)).toBe(true);
  });

  run('that opens while the payment is signed keeps the signed bytes here', async () => {
    const { actions, deliver, dependencies, instruct, refresh, relayer, settle } = fixture;
    const [given, other] = [await deliver(), await deliver()];
    const broadcast = jest.spyOn(relayer, 'broadcast');
    let questions = 0;
    dependencies.containment = async ({ orderKey }) => {
      if (orderKey === given.orderKey && (questions += 1) > 1) stopped.add(orderKey);
      return stopped.has(orderKey) ? INCIDENT : null;
    };
    const payment = await instruct(given, await actions.acceptance(given));
    expect(payment).toMatchObject({
      state: 'submitted',
      reason: 'Not sent, because of a reconciliation incident',
    });
    await refresh(payment);
    expect(broadcast).not.toHaveBeenCalled();
    // The unsent payment holds a relayer nonce. The dispute of another order must still get through.
    await settle(await instruct(other, await actions.dispute(other)));
    expect(await isDisputed(other)).toBe(true);
    expect((await trade(given)).remaining).toBe(FINAL_TRANCHE);
  });

  run('is found again before a lost payment is repeated', async () => {
    const { actions, deliver, instruct, refresh, relayer, settle } = fixture;
    const given = await deliver();
    jest.spyOn(relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
    const lost = await instruct(given, await actions.acceptance(given));
    stopped.add(given.orderKey);
    const broadcast = jest.spyOn(relayer, 'broadcast');
    broadcast.mockClear();
    await refresh(lost);
    expect(broadcast).not.toHaveBeenCalled();
    stopped.clear();
    await settle(lost);
    expect((await trade(given)).remaining).toBe(0n);
  });

  run('that nobody can read stops payments and no protection', async () => {
    const { actions, deliver, dependencies, instruct, service, settle } = fixture;
    const given = await deliver();
    dependencies.containment = createOrderContainmentReader(null);
    expect((await instruct(given, await actions.acceptance(given))).state).toBe('waiting');
    expect(await service.orderState(OWNER, given)).toMatchObject({
      incident: { state: 'UNKNOWN', incidentReference: null },
    });
    await settle(await instruct(given, await actions.dispute(given)));
  });

  run('is reported apart from the pause of the escrow', async () => {
    const { chain, deliver, service } = fixture;
    const given = await deliver();
    stopped.add(given.orderKey);
    expect(await service.orderState(OWNER, given)).toMatchObject({
      incident: INCIDENT,
      orderPaused: false,
    });
    await (await chain.escrow.connect(chain.admins[0]).pauseTrade(BigInt(given.orderKey))).wait();
    // Only a final pause counts as protection by the escrow.
    expect((await service.orderState(OWNER, given)).orderPaused).toBe(false);
    await chain.finalize();
    expect((await service.orderState(OWNER, given)).orderPaused).toBe(true);
  });

  run('sees a final pause of the whole escrow on every order', async () => {
    const { chain, deliver, service } = fixture;
    const given = await deliver();
    await (await chain.escrow.connect(chain.admins[0]).pause()).wait();
    expect((await service.orderState(OWNER, given)).orderPaused).toBe(false);
    await chain.finalize();
    expect((await service.orderState(OWNER, given)).orderPaused).toBe(true);
    expect(await chain.escrow.orderPaused(given.orderKey)).toBe(false);
  });
});

test('the reader asks the internal service and accepts only its signed answer', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signer = {
    keyId: 'local',
    sign: async (bytes: Buffer) => sign('sha256', bytes, privateKey),
  };
  const order = {
    chainId: 31337,
    escrowAddress: `0x${'1'.repeat(40)}`,
    orderKey: `0x${'2'.repeat(64)}`,
  };
  let answer: (challenge: string) => Promise<unknown> = async () => ({});
  let status = 200;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://local');
    expect(url.pathname).toBe(
      `/order-containments/${order.chainId}/${order.escrowAddress}/${order.orderKey}`,
    );
    void answer(url.searchParams.get('challenge')!).then((body) => {
      response.statusCode = status;
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const read = createOrderContainmentReader({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    publicKeys: new Map([['local', publicKey]]),
  });
  try {
    for (const found of [null, INCIDENT]) {
      answer = (challenge) => attestOrderContainment(order, found, { challenge, signer });
      expect(await read(order)).toEqual(found);
    }
    // An older image answers 404, and that must not look like a clear order.
    status = 404;
    await expect(read(order)).rejects.toThrow('unavailable');
    status = 200;
    answer = () => attestOrderContainment(order, null, { challenge: 'a'.repeat(64), signer });
    await expect(read(order)).rejects.toThrow('does not verify');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
