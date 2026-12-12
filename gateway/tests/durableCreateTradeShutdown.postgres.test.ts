/** SPDX-License-Identifier: Apache-2.0 */
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { localQueue, makeDurableTrade } from './helpers/durableCreateTradeFixture';
import { createTradeCommandDraft } from '../src/core/createTradeCommandStore';
import { config } from './helpers/gaslessManagedSignerFixtures';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('durable command shutdown', () => {
  test('an outstanding simulation cannot cross the signing fence after shutdown begins', async () => {
    const database = await createUserActionEnginePostgres();
    let finishSimulation!: () => void;
    let simulated!: () => void;
    const reached = new Promise<void>((resolve) => {
      simulated = resolve;
    });
    const held = new Promise<void>((resolve) => {
      finishSimulation = resolve;
    });
    const execute = jest.fn();
    const queue = localQueue(database.runtime!, execute, 5, {
      drainTimeoutMs: 5,
      simulateCreateTrade: async () => {
        simulated();
        await held;
        return { gasEstimate: 22000n };
      },
    });
    try {
      const input = await makeDurableTrade(database.runtime!);
      await expect(queue.service.executeCreateTrade(input)).rejects.toMatchObject({
        statusCode: 503,
      });
      const cycle = queue.runtime.runOnce();
      await reached;
      await queue.runtime.stop();
      finishSimulation();
      await cycle;
      expect(execute).not.toHaveBeenCalled();
      expect(
        await queue.commands.inspect(createTradeCommandDraft(input, config.usdcAddress).commandId),
      ).toMatchObject({ state: 'pending', failureCode: 'pre_signing_unavailable' });
    } finally {
      finishSimulation();
      await queue.runtime.stop();
      await database.close();
    }
  }, 30000);
});
