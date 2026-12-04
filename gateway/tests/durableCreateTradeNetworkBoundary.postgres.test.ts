/** SPDX-License-Identifier: Apache-2.0 */
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
} from './helpers/durableCreateTradeFixture';
import { GASLESS_RELAYER_BROADCAST_LOCK_KEY } from '../src/core/gaslessRelayerBroadcastLock';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('durable command external-call boundary', () => {
  test('redrive releases database locks and connections during external simulation', async () => {
    const database = await createUserActionEnginePostgres();
    const pool = database.runtime!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const runtime = localQueue(
      pool,
      async () => {
        throw new Error('Unexpected execution');
      },
      10,
      {
        simulateCreateTrade: async () => {
          entered();
          await held;
          return { gasEstimate: 22000n };
        },
      },
    );
    let redriving: Promise<unknown> | undefined;
    try {
      await expect(
        runtime.service.executeCreateTrade(await makeDurableTrade(pool)),
      ).rejects.toMatchObject({ statusCode: 503 });
      const claim = (await runtime.commands.claim())!;
      await runtime.commands.preSigningFailure(claim, 'pre_signing_validation');
      redriving = runtime.runtime.redrive({
        commandId: claim.commandId,
        generation: claim.generation,
        actor: 'fixture-operator',
        reason: 'simulation_restored',
        evidenceReference: 'incident/network-boundary',
      });
      await started;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(
          'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS unlocked',
          [GASLESS_RELAYER_BROADCAST_LOCK_KEY],
        );
        expect(result.rows[0].unlocked).toBe(true);
        expect(pool.totalCount - pool.idleCount).toBe(1);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      release();
      await redriving;
      const audit = await pool.query(
        "SELECT count(*)::int AS count FROM gasless_create_trade_attempts WHERE command_id=$1 AND event_type='redriven'",
        [claim.commandId],
      );
      expect(audit.rows[0].count).toBe(1);
    } finally {
      release();
      await redriving;
      await runtime.runtime.stop();
      await database.close();
    }
  }, 30_000);

  test('releases database locks and connections while the executor waits for an external result', async () => {
    const database = await createUserActionEnginePostgres();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pool = database.runtime!;
    const runtime = localQueue(
      pool,
      async (input) => {
        entered();
        await held;
        const evidence = await recordLocalTransaction(pool, input);
        await evidence.recorder.markConfirmationPending(evidence.txHash);
        return { txHash: evidence.txHash };
      },
      10,
      { leaseSeconds: 120 },
    );
    let running: Promise<void> | undefined;
    try {
      await expect(
        runtime.service.executeCreateTrade(await makeDurableTrade(pool)),
      ).rejects.toMatchObject({ statusCode: 503 });
      running = runtime.runtime.runOnce();
      await started;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(
          'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS unlocked',
          [GASLESS_RELAYER_BROADCAST_LOCK_KEY],
        );
        expect(result.rows[0].unlocked).toBe(true);
        // One connection is this probe; no worker transaction or session remains checked out.
        expect(pool.totalCount - pool.idleCount).toBe(1);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      release();
      await running;
      await runtime.runtime.stop();
      await database.close();
    }
  }, 30_000);
});
