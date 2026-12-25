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
import { makeDurableTrade, recordLocalTransaction } from './helpers/durableCreateTradeFixture';
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import { createPostgresGaslessNonceReservationStore } from '../src/core/gaslessNonceReservationStore';

async function accept(pool: Pool, label: string, termsVerified?: boolean) {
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
      { ...draft, termsVerified },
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

  test('keeps the accepted terms verdict, and an outage never uses up attempts', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const commands = createPostgresCreateTradeCommandStore(pool);
      const verified = await accept(pool, 'a-verified', true);
      await verified.admit();
      const first = (await commands.claim())!;
      expect(first).toMatchObject({ commandId: verified.draft.commandId, termsVerified: true });
      await commands.preSigningFailure(first, 'pre_signing_validation');

      const older = await accept(pool, 'a-older');
      await older.admit();
      for (let outage = 0; outage < 6; outage++) {
        const claim = (await commands.claim())!;
        expect(claim).toMatchObject({ commandId: older.draft.commandId, termsVerified: false });
        await commands.preSigningFailure(claim, 'terms_unavailable');
        expect(await commands.inspect(claim.commandId)).toMatchObject({
          state: 'pending',
          attempts: 0,
          failureCode: 'terms_unavailable',
        });
        // It is not due again at once, so an outage cannot become a busy loop.
        expect(await commands.claim()).toBeNull();
        await pool.query(
          'UPDATE gasless_create_trade_commands SET available_at=clock_timestamp() WHERE command_id=$1',
          [claim.commandId],
        );
      }
      const expired = (await commands.claim())!;
      await commands.preSigningFailure(expired, 'pre_signing_validation');
      expect(await commands.inspect(expired.commandId)).toMatchObject({ state: 'dead_letter' });
    } finally {
      await database.close();
    }
  }, 30_000);

  test('says it never signed only for its owner, after expiry, and never once signing began', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const commands = createPostgresCreateTradeCommandStore(pool);
      const item = await accept(pool, 'a-renewal');
      await item.admit();
      const { handoffId, sourceApiKeyId } = item.draft.input;
      const answer = () => commands.neverSigned(handoffId, sourceApiKeyId!);
      const deadline = (seconds: number) =>
        database.owner!.query(
          `ALTER TABLE gasless_create_trade_commands DISABLE TRIGGER create_trade_command_guard;
           UPDATE gasless_create_trade_commands SET request_payload=jsonb_set(request_payload,
             '{buyerAuthorization,deadline}',
             to_jsonb(floor(extract(epoch FROM clock_timestamp())+${seconds})::text));
           ALTER TABLE gasless_create_trade_commands ENABLE TRIGGER create_trade_command_guard;`,
        );
      await deadline(600);
      expect(await answer()).toBe(false);
      await deadline(-600);
      expect(await answer()).toBe(true);
      expect(await commands.neverSigned(handoffId, 'another-service')).toBeNull();
      expect(await commands.neverSigned('missing-handoff', sourceApiKeyId!)).toBeNull();

      // Signing was fenced, but the signer was never called. The authorization stays replaceable.
      const refused = (await commands.claim())!;
      await commands.beginSigning(refused);
      expect(await answer()).toBe(false);
      await commands.preSigningFailure(refused, 'pre_signing_validation', 'signing');
      expect(await answer()).toBe(true);
      await commands.redrive(
        {
          commandId: refused.commandId,
          generation: refused.generation,
          actor: 'operator-1',
          reason: 'signer_restored',
          evidenceReference: 'case-1',
        },
        async () => undefined,
      );

      const claim = (await commands.claim())!;
      expect(await answer()).toBe(false);
      await commands.beginSigning(claim);
      expect(await answer()).toBe(false);
      await commands.unknown(claim);
      expect(await answer()).toBe(false);
    } finally {
      await database.close();
    }
  }, 30_000);

  test('an expired pre-signing lease is reassigned once and fences its former owner', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const item = await accept(pool, 'a-lease');
      await item.admit();
      const original = createPostgresCreateTradeCommandStore(pool, { leaseSeconds: 1 });
      const first = (await original.claim())!;
      for (let attempt = 0; attempt < 150; attempt++) {
        const { rows } = await pool.query(
          'SELECT lease_expires_at<=clock_timestamp() AS expired FROM gasless_create_trade_commands WHERE command_id=$1',
          [first.commandId],
        );
        if (rows[0].expired) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const commands = createPostgresCreateTradeCommandStore(pool, { leaseSeconds: 60 });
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

  test('an expired signing owner cannot renew or finalize, and recovery remains observation-only', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      const item = await accept(pool, 'a-signing-expiry');
      await item.admit();
      const commands = createPostgresCreateTradeCommandStore(pool, { leaseSeconds: 1 });
      const claim = (await commands.claim())!;
      await commands.beginSigning(claim);
      expect(await commands.renewSigning(claim)).toBe(true);
      for (let attempt = 0; attempt < 150; attempt++) {
        const { rows } = await pool.query(
          'SELECT lease_expires_at<=clock_timestamp() AS expired FROM gasless_create_trade_commands WHERE command_id=$1',
          [claim.commandId],
        );
        if (rows[0].expired) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await commands.renewSigning(claim)).toBe(false);
      await expect(commands.complete(claim, `0x${'45'.repeat(32)}`)).rejects.toMatchObject({
        statusCode: 409,
      });
      await commands.recover();
      expect(await commands.inspect(claim.commandId)).toMatchObject({
        state: 'unknown',
        attempts: 1,
        transactionHash: null,
      });
      expect(await commands.claim()).toBeNull();
      await expect(commands.beginSigning(claim)).rejects.toMatchObject({ statusCode: 409 });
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

  test.each(['unknown', 'expired', 'missing lease', 'nonce reservation', 'transaction outcome'])(
    'cannot release a signing fence with %s',
    async (condition) => {
      const database = await createUserActionEnginePostgres();
      try {
        const pool = database.runtime!;
        const item = await accept(pool, 'fenced-release');
        await item.admit();
        const commands = createPostgresCreateTradeCommandStore(pool);
        const claim = (await commands.claim())!;
        await commands.beginSigning(claim);

        if (condition === 'unknown') await commands.unknown(claim);
        if (condition === 'expired' || condition === 'missing lease') {
          await pool.query(
            'UPDATE gasless_create_trade_commands SET lease_expires_at=$2 WHERE command_id=$1',
            [claim.commandId, condition === 'expired' ? new Date(0) : null],
          );
        }
        if (condition === 'nonce reservation') {
          const nonces = createPostgresGaslessNonceReservationStore(pool);
          await nonces.reserve({
            chainId: item.input.chainId,
            signerAddress: '0x0000000000000000000000000000000000000998',
            transactionNonce: 0,
            requestId: `0x${'23'.repeat(32)}`,
            applicationRequestId: item.input.requestId,
            resourceType: 'settlement_handoff',
            resourceId: item.input.handoffId,
            operation: 'create_trade',
            intentHash: `0x${'34'.repeat(32)}`,
          });
        }
        if (condition === 'transaction outcome') await recordLocalTransaction(pool, item.input);

        await expect(
          commands.preSigningFailure(claim, 'pre_signing_unavailable', 'signing'),
        ).rejects.toThrow();
        await expect(
          pool.query(
            `UPDATE gasless_create_trade_commands SET state='pending', signing_started_at=NULL,
               lease_token=NULL, lease_expires_at=NULL, failure_code='pre_signing_unavailable'
           WHERE command_id=$1`,
            [claim.commandId],
          ),
        ).rejects.toThrow('create_trade_signing_fence_irreversible');
        expect(await commands.inspect(claim.commandId)).toMatchObject({
          state: condition === 'unknown' ? 'unknown' : 'signing',
        });
      } finally {
        await database.close();
      }
    },
    30_000,
  );

  test('competing commands cannot enter signing together after releasing their claim transactions', async () => {
    const database = await createUserActionEnginePostgres();
    try {
      const pool = database.runtime!;
      await (await accept(pool, 'competing-a')).admit();
      await (await accept(pool, 'competing-b')).admit();
      const firstStore = createPostgresCreateTradeCommandStore(pool);
      const secondStore = createPostgresCreateTradeCommandStore(pool);
      const first = (await firstStore.claim())!;
      const second = (await secondStore.claim())!;
      expect(first.commandId).not.toBe(second.commandId);
      const results = await Promise.allSettled([
        firstStore.beginSigning(first),
        secondStore.beginSigning(second),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
      expect(await firstStore.queueStatus()).toMatchObject({ signing: 1 });
      expect(await secondStore.claim()).toBeNull();
      const winner = results[0].status === 'fulfilled' ? first : second;
      await firstStore.unknown(winner);
      await firstStore.recover();
      expect(await secondStore.claim()).toBeNull();
      expect(await firstStore.inspect(winner.commandId)).toMatchObject({
        state: 'unknown',
        transactionHash: null,
      });
    } finally {
      await database.close();
    }
  }, 30_000);
});
