/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import {
  CREATE_TRADE_MAXIMUM_PENDING,
  createPostgresCreateTradeCommandStore,
  createTradeCommandDraft,
} from '../src/core/createTradeCommandStore';
import { createPostgresSettlementStore } from '../src/core/settlementStore';
import { SettlementService } from '../src/core/settlementService';
import { config } from './helpers/gaslessManagedSignerFixtures';
import { makeDurableTrade } from './helpers/durableCreateTradeFixture';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';

async function accept(pool: Pool, label: string) {
  const input = await makeDurableTrade(pool, label);
  const draft = createTradeCommandDraft(input, config.usdcAddress);
  const settlement = new SettlementService(config, createPostgresSettlementStore(pool));
  const admit = () =>
    settlement.recordExecutionEvent(
      {
        handoffId: input.handoffId,
        eventType: 'accepted',
        executionStatus: 'accepted',
        reconciliationStatus: 'pending',
        observedAt: new Date().toISOString(),
        requestId: input.requestId,
        sourceApiKeyId: input.sourceApiKeyId,
      },
      draft,
    );
  return { input, draft, admit };
}

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('durable create-trade queue boundaries', () => {
  test('capacity rejects additional acceptance atomically and permits it after a slot is freed', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      for (let i = 0; i < CREATE_TRADE_MAXIMUM_PENDING; i++) {
        const item = await accept(pool, `a${i}`);
        await item.admit();
      }
      const overflow = await accept(pool, 'a-overflow');
      await expect(overflow.admit()).rejects.toMatchObject({
        statusCode: 503,
        details: { reason: 'durable_queue_capacity' },
      });
      const settlement = createPostgresSettlementStore(pool);
      expect(await settlement.listExecutionEvents(overflow.input.handoffId)).toEqual([]);
      expect((await settlement.getHandoff(overflow.input.handoffId))?.executionStatus).toBe(
        'pending',
      );
      const commands = createPostgresCreateTradeCommandStore(pool);
      expect(await commands.inspect(overflow.draft.commandId)).toBeNull();
      const claim = (await commands.claim())!;
      await commands.preSigningFailure(claim, 'pre_signing_validation');
      await overflow.admit();
      expect(await commands.inspect(overflow.draft.commandId)).toMatchObject({ state: 'pending' });
    } finally {
      await database.close();
    }
  }, 60_000);

  test('an expired pre-signing lease is reassigned once and fences its former owner', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const item = await accept(pool, 'a-lease');
      await item.admit();
      const commands = createPostgresCreateTradeCommandStore(pool, { leaseSeconds: 1 });
      const first = (await commands.claim())!;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const claims = await Promise.all([commands.claim(), commands.claim()]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const replacement = claims.find((claim) => claim !== null)!;
      expect(replacement.commandId).toBe(first.commandId);
      expect(replacement.input).toEqual(first.input);
      expect(BigInt(replacement.generation)).toBeGreaterThan(BigInt(first.generation));
      await expect(commands.beginSigning(first)).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        commands.preSigningFailure(first, 'pre_signing_validation'),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await commands.inspect(item.draft.commandId)).toMatchObject({
        state: 'leased',
        attempts: 2,
      });
      await commands.preSigningFailure(replacement, 'pre_signing_validation');
    } finally {
      await database.close();
    }
  }, 30_000);

  test('the runtime database role cannot rewrite command identity or attempt evidence', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const item = await accept(pool, 'a-immutable');
      await item.admit();
      await expect(
        pool.query(
          "UPDATE gasless_create_trade_commands SET application_request_id='rewritten' WHERE command_id=$1",
          [item.draft.commandId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          "UPDATE gasless_create_trade_attempts SET event_type='claimed' WHERE command_id=$1",
          [item.draft.commandId],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query('DELETE FROM gasless_create_trade_attempts WHERE command_id=$1', [
          item.draft.commandId,
        ]),
      ).rejects.toThrow();
      const commands = createPostgresCreateTradeCommandStore(pool);
      expect(await commands.inspect(item.draft.commandId)).toMatchObject({
        requestId: item.input.requestId,
        state: 'pending',
      });
      const history = await pool.query(
        'SELECT event_type FROM gasless_create_trade_attempts WHERE command_id=$1',
        [item.draft.commandId],
      );
      expect(history.rows).toEqual([{ event_type: 'accepted' }]);
    } finally {
      await database.close();
    }
  }, 30_000);
});
