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
