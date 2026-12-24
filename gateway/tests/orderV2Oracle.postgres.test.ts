/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import type { OrderActionResult } from '../../oracle/src/order-v2/order-action-service';
import { setupOrderActions } from '../../oracle/tests/helpers/orderActions';
import type { OrderCommandView } from '../src/core/orderV2/orderCommandView';
import type { OrderCommand } from '../src/core/orderV2/orderCommandRow';
import {
  oracleRequestId,
  type OrderOracleClient,
  type OrderOracleReply,
} from '../src/core/orderV2/orderOracleClient';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

/** The real Gateway and Oracle services with their own databases on one chain. Only HTTP is left out. */
const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
jest.setTimeout(120_000);

let mockPool: Pool;
jest.mock('../../oracle/src/database/connection', () => ({
  pool: {
    query: (...args: unknown[]) => Reflect.apply(mockPool.query, mockPool, args) as unknown,
    connect: () => mockPool.connect(),
  },
}));
jest.mock('../../oracle/src/config', () => ({ config: {} }));

(enabled ? describe : describe.skip)('Gateway and Oracle recover together', () => {
  process.env.ORACLE_DISPATCH_POSTGRES_ADMIN_URL ??= process.env.SETTLEMENT_ACTIVITY_DATABASE_URL;
  const f = setupOrderActions((pool) => {
    mockPool = pool;
  });
  let fixture: OrderV2Fixture;
  /** The Gateway stops waiting after this time, and the Oracle goes on. */
  let patience = 60_000;

  beforeAll(async () => {
    const orders = f.service();
    const reply = async (work: Promise<OrderActionResult | null>): Promise<OrderOracleReply> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<OrderOracleReply>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'unknown' }), patience);
      });
      const answered = work.then(
        (answer): OrderOracleReply =>
          answer ? { kind: 'answer', answer: answer as never } : { kind: 'unknown' },
        (): OrderOracleReply => ({ kind: 'unknown' }),
      );
      return Promise.race([answered, timeout]).finally(() => clearTimeout(timer));
    };
    const input = (command: OrderCommand) => ({
      requestId: oracleRequestId(command),
      requestHash: null,
      instruction: command.instruction,
    });
    const oracle: OrderOracleClient = {
      execute: (command) => reply(orders.execute(input(command))),
      observe: (command) => reply(orders.observe(input(command))),
      cancel: (command) => reply(orders.cancel(input(command))),
    };
    fixture = await createOrderV2Fixture({ chain: f.chain, oracle });
  });
  afterEach(() => {
    patience = 60_000;
  });
  afterAll(() => fixture?.close());

  const phase = async (binding: OrderFundingBindingV2) =>
    (await f.chain.escrow.getTrade(binding.orderKey)).phase;
  const follow = async (command: OrderCommandView) => {
    let current = command;
    for (let round = 0; round < 8 && current.state !== 'finalized'; round += 1) {
      await f.chain.finalize();
      await f.confirm();
      current = await fixture.refresh(current);
    }
    expect(current.state).toBe('finalized');
  };

  test('a payment that the Oracle still works on is not reported as taken back', async () => {
    const { actions, fund, instruct, refresh, service } = fixture;
    const binding = await fund();
    const action = await actions.origin();
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const prepare = f.client.prepare.bind(f.client);
    jest.spyOn(f.client, 'prepare').mockImplementationOnce(async (instruction) => {
      await slow;
      return prepare(instruction);
    });
    patience = 300;
    const payment = await instruct(binding, action, 'slow payment');
    expect(payment.state).toBe('sending');
    const outage = jest
      .spyOn(fixture.relayer, 'prepare')
      .mockRejectedValue(new Error('no connection'));
    const dispute = await instruct(binding, await actions.dispute(binding));
    expect(dispute.state).toBe('waiting');
    // The Oracle has not sent it yet, but that is no proof while the first request is at work.
    expect((await refresh(payment)).state).toBe('sending');
    const takeBack = () => service.withdraw(OWNER, 'slow payment', { binding, action });
    await expect(takeBack()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    patience = 60_000;
    const answer = takeBack();
    finish();
    // The first request held the lock, so the payment was sent. The Gateway learns its hash.
    const known = await answer;
    expect(known.state).toBe('submitted');
    await follow(known);
    expect(await phase(binding)).toBe(2n);
    outage.mockRestore();
    await fixture.settle(dispute);
  });

  test('a request that arrives after it was taken back is refused', async () => {
    const { actions, fund, instruct, service } = fixture;
    const binding = await fund();
    const action = await actions.origin();
    const command = { binding, action };
    const lost = f.request(binding, action as never, 'late copy');
    const sent = await f.chain.oracleTransactions();
    expect((await f.service().cancel(lost)).outcome).toBe('rejected');
    expect((await f.service().execute(lost)).outcome).toBe('rejected');
    expect((await service.withdraw(OWNER, 'never arrived', command)).state).toBe('withdrawn');
    expect((await instruct(binding, action, 'never arrived')).state).toBe('withdrawn');
    expect(await f.chain.oracleTransactions()).toBe(sent);
    await follow(await instruct(binding, action));
  });

  test('a lost payment of a disputed order does not stop the payment of another order', async () => {
    const { actions, fund, instruct } = fixture;
    const [disputed, other] = [await fund(), await fund()];
    const down = jest.spyOn(f.client, 'broadcast').mockRejectedValue(new Error('refused'));
    const lost = await instruct(disputed, await actions.origin());
    expect(lost.state).toBe('submitted');
    down.mockRestore();
    await fixture.settle(await instruct(disputed, await actions.dispute(disputed)));
    await follow(await instruct(other, await actions.origin()));
    expect(await phase(disputed)).toBe(1n);
    expect((await fixture.refresh(lost)).state).toBe('waiting');
  });

  test('one failed signature stops neither this order nor another one', async () => {
    const { actions, fund, instruct } = fixture;
    const [first, second] = [await fund(), await fund()];
    jest.spyOn(f.client, 'sign').mockRejectedValueOnce(new Error('signer timeout'));
    const failed = await instruct(first, await actions.origin());
    expect(failed.state).toBe('waiting');
    await follow(await instruct(second, await actions.origin()));
    await follow(failed);
  });

  describe('one nonce with more than two transactions', () => {
    /** Signs and stores what follows, but no node gets it. Returns the signed bytes. */
    const loseBroadcasts = () => {
      const lost: string[] = [];
      const deliver = f.client.broadcast.bind(f.client);
      const spy = jest.spyOn(f.client, 'broadcast').mockImplementation((raw) => {
        lost.push(raw);
        return Promise.reject(new Error('timeout'));
      });
      return { lost, deliver, restore: () => spy.mockRestore() };
    };
    const failNextSignature = () =>
      jest.spyOn(f.client, 'sign').mockRejectedValueOnce(new Error('signer timeout'));

    test('a payment returns when the hold that took its nonce had to be signed twice', async () => {
      const { actions, fund, instruct, refresh } = fixture;
      const binding = await fund();
      const outage = loseBroadcasts();
      const lost = await instruct(binding, await actions.origin());
      outage.restore();
      failNextSignature();
      await follow(await instruct(binding, actions.hold('signed twice')));
      await follow(await instruct(binding, await actions.resolve('signed twice')));
      await follow(await refresh(lost));
      expect(await phase(binding)).toBe(2n);
    });

    test('a lost payment keeps its nonce when the hold that wanted it was never signed', async () => {
      const { actions, fund, instruct, refresh } = fixture;
      const [binding, other] = [await fund(), await fund()];
      const outage = loseBroadcasts();
      const lost = await instruct(binding, await actions.origin());
      outage.restore();
      failNextSignature();
      const hold = await instruct(other, actions.hold('never signed'));
      expect(hold.state).toBe('waiting');
      await refresh(lost);
      await f.chain.finalize();
      expect(await phase(binding)).toBe(2n);
      await follow(lost);
      await follow(hold);
    });

    test('taking back a lost payment never sends it again', async () => {
      const { actions, fund, instruct, service } = fixture;
      const [binding, other] = [await fund(), await fund()];
      const action = await actions.origin();
      const outage = loseBroadcasts();
      await instruct(binding, action, 'wrong receipt');
      outage.restore();
      const takeBack = () => service.withdraw(OWNER, 'wrong receipt', { binding, action });
      for (let round = 0; round < 3; round += 1) {
        expect((await takeBack()).state).toBe('submitted');
        await f.chain.finalize();
        await f.confirm();
      }
      expect(await phase(binding)).toBe(1n);
      await follow(await instruct(other, actions.hold('takes the nonce')));
      expect((await takeBack()).state).toBe('waiting');
      expect((await takeBack()).state).toBe('withdrawn');
      expect(await phase(binding)).toBe(1n);
    });

    test('the signer stays free when a payment arrives while its nonce is signed again', async () => {
      const { actions, fund, instruct } = fixture;
      const [paid, other] = [await fund(), await fund()];
      const outage = loseBroadcasts();
      const payment = await instruct(paid, await actions.origin());
      outage.restore();
      const sign = f.client.sign.bind(f.client);
      jest.spyOn(f.client, 'sign').mockImplementationOnce(async (transaction) => {
        await outage.deliver(outage.lost[0]);
        for (let round = 0; round < 3; round += 1) {
          await f.chain.finalize();
          await f.confirm();
        }
        return sign(transaction);
      });
      const hold = await instruct(paid, actions.hold('too late to sign'));
      await follow(await instruct(other, actions.hold('another order')));
      await follow(payment);
      await follow(hold);
    });

    test('two lost payments of two orders both return after a hold', async () => {
      const { actions, fund, instruct, refresh } = fixture;
      const [first, second] = [await fund(), await fund()];
      const outage = loseBroadcasts();
      const lost = [
        await instruct(first, await actions.origin()),
        await instruct(second, await actions.origin()),
      ];
      outage.restore();
      await follow(await instruct(second, actions.hold('second order')));
      await follow(await instruct(second, await actions.resolve('second order')));
      for (const payment of lost) await follow(await refresh(payment));
      expect([await phase(first), await phase(second)]).toEqual([2n, 2n]);
    });

    test('the first of three arrives late, and the signer stays free', async () => {
      const { actions, fund, instruct } = fixture;
      const orders = [await fund(), await fund(), await fund()];
      const outage = loseBroadcasts();
      const payments: OrderCommandView[] = [];
      for (const binding of orders) payments.push(await instruct(binding, await actions.origin()));
      expect(new Set(outage.lost).size).toBe(3);
      outage.restore();
      await outage.deliver(outage.lost[0]);
      for (const payment of payments) await follow(payment);
      await follow(await instruct(await fund(), actions.hold('a new order')));
    });

    test('a payment arrives late after a hold was signed twice and lost', async () => {
      const { actions, fund, instruct, refresh } = fixture;
      const [paid, other] = [await fund(), await fund()];
      const outage = loseBroadcasts();
      const payment = await instruct(paid, await actions.origin());
      failNextSignature();
      const hold = await refresh(await instruct(paid, actions.hold('late payment')));
      expect(hold.state).toBe('submitted');
      outage.restore();
      await outage.deliver(outage.lost[0]);
      await follow(payment);
      await follow(await instruct(other, actions.hold('other order')));
      // The payment was on its way before the report. The hold still protects what is left.
      await follow(hold);
    });
  });
});
