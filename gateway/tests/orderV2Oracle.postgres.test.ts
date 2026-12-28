/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';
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
  /** A cancel that reaches the Oracle long after the Gateway sent it. */
  let lateCancel: (command: OrderCommand) => Promise<OrderActionResult>;

  beforeAll(async () => {
    const orders = f.service({
      requirePermit: async (row, signed) => {
        if (!(await fixture.service.mayPay(row.request_id, row.order_instruction_digest, signed)))
          throw new Error('The Gateway refused this payment');
      },
    });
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
    lateCancel = (command) => orders.cancel(input(command));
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

  /** The Oracle is still preparing this payment when the Gateway stops waiting for it. */
  const slowPayment = async (name: string) => {
    const { actions, fund, instruct, service } = fixture;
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
    const payment = await instruct(binding, action, name);
    expect(payment.state).toBe('sending');
    const takeBack = () => service.withdraw(OWNER, name, { binding, action });
    return { binding, finish, payment, takeBack };
  };

  test('a payment that the Oracle still works on is not reported as taken back', async () => {
    const { binding, finish, payment, takeBack } = await slowPayment('slow payment');
    // The Oracle has not sent it yet, but that is no proof while the first request is at work.
    expect((await fixture.refresh(payment)).state).toBe('sending');
    await expect(takeBack()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    patience = 60_000;
    const answer = takeBack();
    finish();
    // The first request held the lock, so the payment was sent. The Gateway learns its hash.
    const known = await answer;
    expect(known.state).toBe('submitted');
    await follow(known);
    expect(await phase(binding)).toBe(2n);
  });

  // Before the audit of 25 December this payment was still sent, although the dispute was recorded.
  test('a dispute that is recorded before the Oracle signs stops its payment', async () => {
    const { actions, instruct } = fixture;
    const { binding, finish, payment, takeBack } = await slowPayment('disputed while prepared');
    const sent = jest.spyOn(f.client, 'broadcast');
    const signed = jest.spyOn(f.client, 'sign');
    const outage = jest
      .spyOn(fixture.relayer, 'prepare')
      .mockRejectedValue(new Error('no connection'));
    const dispute = await instruct(binding, await actions.dispute(binding));
    expect(dispute.state).toBe('waiting');
    patience = 60_000;
    const answer = takeBack();
    finish();
    expect(await answer).toMatchObject({ commandId: payment.commandId, state: 'withdrawn' });
    expect(signed).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    outage.mockRestore();
    await fixture.settle(dispute);
    expect(await phase(binding)).toBe(1n);
  });

  test('a dispute that is recorded while the Oracle signs keeps the payment here', async () => {
    const { actions, fund, instruct, refresh, relayer } = fixture;
    const binding = await fund();
    const action = await actions.dispute(binding);
    const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
    const sign = f.client.sign.bind(f.client);
    let dispute: OrderCommandView | undefined;
    jest.spyOn(f.client, 'sign').mockImplementationOnce(async (transaction) => {
      dispute = await instruct(binding, action);
      return sign(transaction);
    });
    const sent = jest.spyOn(f.client, 'broadcast');
    const payment = await instruct(binding, await actions.origin());
    expect(payment.state).toBe('submitted');
    await refresh(payment);
    expect(sent).not.toHaveBeenCalled();
    outage.mockRestore();
    await fixture.settle(dispute!);
    expect(await phase(binding)).toBe(1n);
  });

  describe('newer facts while the Oracle works on a payment', () => {
    /** The payment may still go out, and the Oracle can send no hold for now. */
    const underWay = async (name: string) => {
      const { actions, service, store } = fixture;
      const slow = await slowPayment(`${name} pay`);
      patience = 60_000;
      const prepare = f.client.prepare.bind(f.client);
      jest.spyOn(f.client, 'prepare').mockImplementation(async (instruction) => {
        if (instruction.action.type === 'hold_correction') throw new Error('no connection');
        return prepare(instruction);
      });
      const row = async (id: string) => (await store.byOperationId(OWNER, `${name} ${id}`))!;
      const hold = (id: string, raisedAt: number) =>
        service.instruct(OWNER, `${name} ${id}`, {
          binding: slow.binding,
          action: actions.hold(`${name} issue`, raisedAt),
        });
      /** The slow payment asks the Gateway one last time. It must not go out. */
      const staysUnpaid = async () => {
        const payment = await row('pay');
        expect(await service.mayPay(oracleRequestId(payment), payment.digest)).toBe(false);
        slow.finish();
        expect((await slow.takeBack()).state).toBe('withdrawn');
        expect(await phase(slow.binding)).toBe(1n);
      };
      return { ...slow, row, hold, staysUnpaid };
    };

    test('a stop between the cancel and its record keeps the protection', async () => {
      const { hold, row, staysUnpaid } = await underWay('stopped');
      const { service, store } = fixture;
      const first = await hold('h1', 1);
      const stop = jest.spyOn(store, 'end').mockRejectedValueOnce(new Error('process stopped'));
      await expect(hold('h2', 2)).rejects.toThrow('process stopped');
      stop.mockRestore();
      expect((await service.refresh(OWNER, first.commandId)).state).toBe('refused');
      expect(await row('h2')).toBeNull();
      await staysUnpaid();
      expect((await hold('h2', 2)).state).toBe('waiting');
    });

    test('a check of the old hold that crosses its replacement keeps the protection', async () => {
      const { hold, row, staysUnpaid } = await underWay('crossed');
      const { service, dependencies } = fixture;
      const { oracle } = dependencies;
      const first = await hold('h1', 1);
      const [execute, cancel] = [oracle.execute.bind(oracle), oracle.cancel.bind(oracle)];
      let goOn: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (goOn = resolve));
      let poll: Promise<OrderCommandView> | undefined;
      jest.spyOn(oracle, 'cancel').mockImplementationOnce(async (command) => {
        const answer = await cancel(command);
        await new Promise<void>((claimed) => {
          jest.spyOn(oracle, 'execute').mockImplementationOnce(async (asked) => {
            claimed();
            await gate;
            return execute(asked);
          });
          poll = service.refresh(OWNER, first.commandId);
        });
        return answer;
      });
      await expect(hold('h2', 2)).rejects.toMatchObject({ code: 'CONFLICT' });
      goOn();
      expect((await poll)?.state).toBe('refused');
      expect(await row('h2')).toBeNull();
      await staysUnpaid();
      expect((await hold('h2', 2)).state).toBe('waiting');
    });

    test('a late cancel does not end a newer hold with the same facts', async () => {
      const { binding, hold, row, staysUnpaid } = await underWay('late');
      const { actions, service } = fixture;
      await hold('h1', 1);
      const old = await row('h1');
      const same = { binding, action: actions.hold('late issue', 1) };
      expect((await service.withdraw(OWNER, 'late h1', same)).state).toBe('withdrawn');
      const newest = await hold('h2', 1);
      expect((await lateCancel(old)).outcome).toBe('rejected');
      expect((await service.refresh(OWNER, newest.commandId)).state).toBe('waiting');
      await staysUnpaid();
    });

    test('the newest hold stays when it asks for the first facts again', async () => {
      const { hold, row, staysUnpaid } = await underWay('again');
      const { service, dependencies } = fixture;
      const { oracle } = dependencies;
      await hold('A', 1);
      const cancel = oracle.cancel.bind(oracle);
      let newest: OrderCommandView | undefined;
      jest.spyOn(oracle, 'cancel').mockImplementationOnce(async (command) => {
        newest = await hold('A again', 1);
        return cancel(command);
      });
      expect((await hold('B', 2)).state).toBe('withdrawn');
      expect((await service.refresh(OWNER, newest!.commandId)).state).toBe('waiting');
      expect((await row('A')).state).toBe('withdrawn');
      await staysUnpaid();
    });
  });

  test('a payment waits while newer facts for it are on their way', async () => {
    const { actions, dependencies, fund, service } = fixture;
    const binding = await fund();
    const action = await actions.origin();
    jest.spyOn(f.client, 'prepare').mockRejectedValueOnce(new Error('no connection'));
    const first = await service.instruct(OWNER, 'old facts', { binding, action });
    expect(first.state).toBe('waiting');
    const newer = { binding, action: { ...action, netGrams: '1999999999' } };
    jest.spyOn(dependencies.oracle, 'cancel').mockResolvedValueOnce({ kind: 'unknown' });
    await expect(service.instruct(OWNER, 'new facts', newer)).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect((await service.refresh(OWNER, first.commandId)).state).toBe('waiting');
    expect(await phase(binding)).toBe(1n);
    // Taking the newer facts back frees the payment. It never has to wait for a service that is gone.
    expect((await service.withdraw(OWNER, 'new facts', newer)).state).toBe('withdrawn');
    await follow(await service.refresh(OWNER, first.commandId));
    expect(await phase(binding)).toBe(2n);
  });

  describe('a payment on its way when newer facts wait', () => {
    /** The newer facts are reserved, but the Oracle gave no answer about the older ones. */
    const reserve = async (binding: OrderFundingBindingV2, name: string) => {
      const { actions, dependencies, service } = fixture;
      const newer = { binding, action: { ...(await actions.origin()), evidence: id(name) } };
      const lost = jest.spyOn(dependencies.oracle, 'cancel');
      lost.mockResolvedValueOnce({ kind: 'unknown' });
      await expect(service.instruct(OWNER, name, newer)).rejects.toMatchObject({
        code: 'UPSTREAM_UNAVAILABLE',
      });
      return () => service.instruct(OWNER, name, newer);
    };

    test('a request that never arrived does not go out with the old facts', async () => {
      const { actions, dependencies, fund, instruct, refresh } = fixture;
      const binding = await fund();
      jest.spyOn(dependencies.oracle, 'execute').mockResolvedValueOnce({ kind: 'unknown' });
      const first = await instruct(binding, await actions.origin());
      expect(first.state).toBe('sending');
      const again = await reserve(binding, 'newer after a lost request');
      expect((await refresh(first)).state).toBe('sending');
      expect(await phase(binding)).toBe(1n);
      await follow(await again());
      expect((await refresh(first)).state).toBe('withdrawn');
      expect(await phase(binding)).toBe(2n);
    });

    test('a payment that the Oracle still prepares is not signed', async () => {
      const { binding, finish, payment } = await slowPayment('slow and overtaken');
      patience = 60_000;
      const again = await reserve(binding, 'newer while it is prepared');
      const signed = jest.spyOn(f.client, 'sign');
      const answer = again();
      finish();
      const newer = await answer;
      expect(signed).toHaveBeenCalledTimes(1);
      expect((await fixture.refresh(payment)).state).toBe('withdrawn');
      await follow(newer);
      expect(await phase(binding)).toBe(2n);
    });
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
