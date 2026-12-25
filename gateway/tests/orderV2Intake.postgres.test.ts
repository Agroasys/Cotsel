/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import { OrderCommandService } from '../src/core/orderV2/orderCommandService';
import { oracleRequestId } from '../src/core/orderV2/orderOracleClient';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
jest.setTimeout(90_000);

(enabled ? describe : describe.skip)('repeated, crossing and replaced requests', () => {
  let fixture: OrderV2Fixture;
  /** Records requests and sends nothing. */
  let paused: OrderCommandService;
  beforeAll(async () => {
    fixture = await createOrderV2Fixture();
    paused = new OrderCommandService({ ...fixture.dependencies, isPaused: () => true });
  });
  beforeEach(() => {
    fixture.oracle.mode = 'normal';
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fixture?.close());

  const remaining = async ({ orderKey }: OrderFundingBindingV2) =>
    (await fixture.chain.escrow.getTrade(orderKey)).remaining;
  const stateOf = async (operation: string) =>
    (await fixture.store.byOperationId(OWNER, operation))?.state;
  /** Three versions of the same fact, each newer than the one before. */
  const versions = async (name: string) => {
    const binding = await fixture.fund();
    const origin = await fixture.actions.origin();
    const send = (version: string, service = paused) =>
      service.instruct(OWNER, `${name}-${version}`, {
        binding,
        action: { ...origin, evidence: id(`${name} ${version}`) },
      });
    return { binding, send };
  };

  describe('two operations with the same instruction', () => {
    test('one that is taken back before it arrives never pays, and the other stays', async () => {
      const { actions, deliver, instruct, service, settle } = fixture;
      const binding = await deliver();
      const action = await actions.acceptance(binding);
      const first = await paused.instruct(OWNER, 'waits', { binding, action });
      const second = await service.withdraw(OWNER, 'crossing', { binding, action });
      expect(second.state).toBe('withdrawn');
      expect(second.commandId).not.toBe(first.commandId);
      expect(await stateOf('waits')).toBe('waiting');
      expect((await instruct(binding, action, 'crossing')).state).toBe('withdrawn');
      await fixture.chain.finalize();
      expect(await remaining(binding)).toBe(40_000_000n);
      // Nobody took the first one back.
      await settle(first);
    });

    test('both ids name one command, so taking back the later one stops the payment', async () => {
      const { actions, deliver, instruct, service } = fixture;
      const binding = await deliver();
      const action = await actions.acceptance(binding);
      const [first, second] = await Promise.all(
        ['one', 'two'].map((name) => paused.instruct(OWNER, name, { binding, action })),
      );
      expect(second.commandId).toBe(first.commandId);
      const taken = await service.withdraw(OWNER, 'two', { binding, action });
      expect(taken).toMatchObject({ commandId: first.commandId, state: 'withdrawn' });
      for (const name of ['one', 'two'])
        expect((await instruct(binding, action, name)).state).toBe('withdrawn');
      expect(await remaining(binding)).toBe(40_000_000n);
    });

    test('an id keeps its instruction, also when it only repeated another one', async () => {
      const { actions, deliver } = fixture;
      const binding = await deliver();
      const action = await actions.acceptance(binding);
      await paused.instruct(OWNER, 'original', { binding, action });
      await paused.instruct(OWNER, 'repeated', { binding, action });
      const other = { binding, action: actions.hold('something else') };
      for (const name of ['original', 'repeated'])
        await expect(paused.instruct(OWNER, name, other)).rejects.toMatchObject({
          code: 'CONFLICT',
        });
    });
  });

  describe('an instruction of the Oracle that newer facts replace', () => {
    test('a repeat of the old request changes nothing', async () => {
      const { send } = await versions('repeat');
      await send('A');
      expect((await send('B')).state).toBe('waiting');
      const cancel = jest.spyOn(fixture.oracle, 'cancel');
      expect((await send('A')).state).toBe('withdrawn');
      expect(cancel).not.toHaveBeenCalled();
      expect(await stateOf('repeat-B')).toBe('waiting');
    });

    test('a replacement that stopped halfway cannot come back over a newer one', async () => {
      const { binding, send } = await versions('halfway');
      await send('A');
      // The Oracle ruled out A, and then the process stopped before B was recorded.
      const stop = jest
        .spyOn(fixture.store, 'submit')
        .mockRejectedValueOnce(new Error('process stopped'));
      await expect(send('B')).rejects.toThrow('process stopped');
      stop.mockRestore();
      expect(await stateOf('halfway-A')).toBe('withdrawn');
      const newest = await send('C');
      expect(newest.state).toBe('waiting');
      expect((await send('B')).state).toBe('withdrawn');
      expect(await stateOf('halfway-C')).toBe('waiting');
      const paid = await fixture.settle(newest);
      expect(JSON.stringify(paid.evidence?.events)).toContain(id('halfway C'));
      expect((await fixture.chain.escrow.getTrade(binding.orderKey)).phase).toBe(2n);
    });

    test('a replacement that stopped halfway finishes when nothing newer came', async () => {
      const { send } = await versions('finish');
      await send('A');
      fixture.oracle.mode = 'lose_answer';
      await expect(send('B')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
      expect(await stateOf('finish-A')).toBe('waiting');
      fixture.oracle.mode = 'normal';
      expect((await send('B')).state).toBe('waiting');
      expect(await stateOf('finish-A')).toBe('withdrawn');
    });

    test('of two replacements at the same time the one that asked last stays', async () => {
      const { send } = await versions('race');
      await send('A');
      let release: () => void = () => undefined;
      const bothAsked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const cancel = fixture.oracle.cancel.bind(fixture.oracle);
      let asked = 0;
      jest.spyOn(fixture.oracle, 'cancel').mockImplementation(async (command) => {
        asked += 1;
        if (asked === 2) release();
        await bothAsked;
        return cancel(command);
      });
      const older = send('B');
      while (asked < 1) await new Promise((done) => setTimeout(done, 5));
      const newer = send('C');
      const states = (await Promise.all([older, newer])).map(({ state }) => state);
      expect(states).toEqual(['withdrawn', 'waiting']);
      expect((await send('B')).state).toBe('withdrawn');
      expect(await stateOf('race-C')).toBe('waiting');
    });

    test.each(['a repeat under another id', 'an older request that was taken back'])(
      '%s does not count as newer facts',
      async (earlier) => {
        const { binding, send } = await versions(earlier);
        const first = await send('A');
        const action = { ...(await fixture.actions.origin()), evidence: id(`${earlier} A`) };
        if (earlier.startsWith('a repeat')) {
          const { handedOverAt } = (await fixture.store.byOperationId(OWNER, `${earlier}-A`))!
            .instruction.action as { handedOverAt: string };
          const again = { binding, action: { ...action, handedOverAt } };
          const repeated = await paused.instruct(OWNER, `${earlier}-again`, again);
          expect(repeated.commandId).toBe(first.commandId);
        } else await paused.withdraw(OWNER, `${earlier}-other`, { binding, action });
        expect((await send('B')).state).toBe('waiting');
        expect(await stateOf(`${earlier}-A`)).toBe('withdrawn');
      },
    );

    test('a late retry of an older replacement does not stop the next one', async () => {
      const { send } = await versions('chain');
      await send('A');
      const stop = jest
        .spyOn(fixture.store, 'submit')
        .mockRejectedValueOnce(new Error('process stopped'));
      await expect(send('B')).rejects.toThrow('process stopped');
      stop.mockRestore();
      expect((await send('C')).state).toBe('waiting');
      expect((await send('B')).state).toBe('withdrawn');
      expect((await send('D')).state).toBe('waiting');
      expect(await stateOf('chain-C')).toBe('withdrawn');
    });

    test('the newest request wins, also when it asks for the first facts again', async () => {
      const { binding, send } = await versions('back');
      await send('A');
      const { action } = (await fixture.store.byOperationId(OWNER, 'back-A'))!.instruction;
      const cancel = fixture.oracle.cancel.bind(fixture.oracle);
      let newest: Awaited<ReturnType<typeof send>> | undefined;
      jest.spyOn(fixture.oracle, 'cancel').mockImplementationOnce(async (command) => {
        newest = await paused.instruct(OWNER, 'back-again', { binding, action });
        return cancel(command);
      });
      expect((await send('B')).state).toBe('withdrawn');
      expect(newest?.state).toBe('waiting');
      expect(await stateOf('back-again')).toBe('waiting');
      expect(await stateOf('back-A')).toBe('withdrawn');
    });
  });

  describe('a hold that newer facts replace while a payment is on its way', () => {
    const underWay = async (name: string) => {
      const { actions, fund, oracle, service, store } = fixture;
      const binding = await fund();
      oracle.mode = 'lose_request';
      const paid = { binding, action: await actions.origin() };
      await service.instruct(OWNER, `${name}-pay`, paid);
      oracle.mode = 'normal';
      const payment = (await store.byOperationId(OWNER, `${name}-pay`))!;
      const mayPay = () => service.mayPay(oracleRequestId(payment), payment.digest);
      expect(await mayPay()).toBe(true);
      jest.spyOn(oracle, 'execute').mockResolvedValue({ kind: 'declined', reason: 'busy' });
      const holds = (operation: string, raisedAt: number) =>
        [
          OWNER,
          `${name}-${operation}`,
          { binding, action: actions.hold(`${name} issue`, raisedAt) },
        ] as const;
      await service.instruct(...holds('h1', 1));
      expect(await mayPay()).toBe(false);
      return { mayPay, holds };
    };

    test('it protects the order until the newer one is recorded', async () => {
      const { mayPay, holds } = await underWay('gap');
      const { service, store } = fixture;
      const stop = jest.spyOn(store, 'submit').mockRejectedValueOnce(new Error('process stopped'));
      await expect(service.instruct(...holds('h2', 2))).rejects.toThrow('process stopped');
      stop.mockRestore();
      expect(await stateOf('gap-h1')).toBe('withdrawn');
      expect(await mayPay()).toBe(false);
      expect((await service.instruct(...holds('h2', 2))).state).toBe('waiting');
      expect(await mayPay()).toBe(false);
    });

    test('taking the newer one back ends the protection', async () => {
      const { mayPay, holds } = await underWay('back out');
      const { service, store } = fixture;
      const stop = jest.spyOn(store, 'submit').mockRejectedValueOnce(new Error('process stopped'));
      await expect(service.instruct(...holds('h2', 2))).rejects.toThrow('process stopped');
      stop.mockRestore();
      expect((await service.withdraw(...holds('h2', 2))).state).toBe('withdrawn');
      expect(await mayPay()).toBe(true);
    });

    test('a repeat of it under another id does not drop the newer one', async () => {
      const { mayPay, holds } = await underWay('alias');
      await fixture.service.instruct(...holds('h1 again', 1));
      expect((await fixture.service.instruct(...holds('h2', 2))).state).toBe('waiting');
      expect(await mayPay()).toBe(false);
    });
  });
});
