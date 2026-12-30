/** SPDX-License-Identifier: Apache-2.0 */
import { HELD_ORDER_EXECUTION } from '@agroasys/sdk';
import { OrderCommandService } from '../src/core/orderV2/orderCommandService';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
jest.setTimeout(90_000);

(enabled ? describe : describe.skip)('who and what an order escrow V2 command may touch', () => {
  let fixture: OrderV2Fixture;
  beforeAll(async () => {
    fixture = await createOrderV2Fixture();
  });
  beforeEach(() => {
    fixture.oracle.mode = 'normal';
    fixture.oracle.asked.length = 0;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fixture?.close());

  const withService = (
    changes: Partial<ConstructorParameters<typeof OrderCommandService>[0]>,
  ): OrderCommandService => new OrderCommandService({ ...fixture.dependencies, ...changes });

  describe('boundaries', () => {
    test('the held gate refuses everything and stores nothing', async () => {
      const { actions, chain, database, fund } = fixture;
      const binding = await fund();
      const held = withService({ gate: HELD_ORDER_EXECUTION });
      const calls = [
        async () => held.fund(OWNER, 'held', await chain.signedRequest()),
        async () => held.instruct(OWNER, 'held', { binding, action: actions.hold('held') }),
        async () => held.refresh(OWNER, 'held'),
        async () => held.withdraw(OWNER, 'held', { binding, action: actions.hold('held') }),
        async () => held.orderState(OWNER, binding),
      ];
      for (const call of calls) await expect(call()).rejects.toThrow('not approved for activation');
      const stored = await database.owner.query(
        `SELECT 1 FROM order_v2_commands WHERE source_operation_id='held'`,
      );
      expect(stored.rowCount).toBe(0);
    });

    test('another service cannot read, change or join an order', async () => {
      const { actions, fund, instruct, service } = fixture;
      const binding = await fund();
      const release = await instruct(binding, await actions.origin());
      await expect(service.refresh('intruder', release.commandId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        service.instruct('intruder', 'op', { binding, action: actions.hold('x') }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    test('a company can take back an unsent dispute, but not one that was sent', async () => {
      const { actions, deliver, instruct, relayer, service, settle } = fixture;
      const binding = await deliver();
      const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
      const dispute = await actions.dispute(binding);
      await instruct(binding, dispute, 'taken back');
      outage.mockRestore();
      const takeBack = (operation: string, action: object) =>
        service.withdraw(OWNER, operation, { binding, action });
      expect((await takeBack('taken back', dispute)).state).toBe('withdrawn');
      const acceptance = await actions.acceptance(binding);
      const payment = await instruct(binding, acceptance, 'already sent');
      // It is on its way, so the answer says so and the caller keeps following it.
      expect(await takeBack('already sent', acceptance)).toMatchObject({
        commandId: payment.commandId,
        state: 'submitted',
      });
      await settle(payment);
    });

    test('an instruction taken back before it arrived is never sent', async () => {
      const { actions, fund, instruct, oracle, service, settle } = fixture;
      const binding = await fund();
      const release = await actions.origin();
      const instruction = { binding, action: release };
      expect((await service.withdraw(OWNER, 'overtaken', instruction)).state).toBe('withdrawn');
      expect((await instruct(binding, release, 'overtaken')).state).toBe('withdrawn');
      expect(oracle.asked).not.toContain('execute:release_origin');
      await settle(await instruct(binding, release));
    });

    test('the database protects identity, history and the single payment', async () => {
      const { database, deliver, instruct, actions, settle } = fixture;
      const binding = await deliver();
      const payment = await settle(await instruct(binding, await actions.acceptance(binding)));
      const run = (sql: string) => database.owner.query(sql, [payment.commandId]);
      await expect(
        run(`UPDATE order_v2_commands SET order_key='0x${'1'.repeat(64)}' WHERE command_id=$1`),
      ).rejects.toThrow('identity_immutable');
      await expect(
        run(`UPDATE order_v2_commands SET reason='changed' WHERE command_id=$1`),
      ).rejects.toThrow('terminal');
      await expect(run('DELETE FROM order_v2_commands WHERE command_id=$1')).rejects.toThrow(
        'history_immutable',
      );
    });
  });
});
