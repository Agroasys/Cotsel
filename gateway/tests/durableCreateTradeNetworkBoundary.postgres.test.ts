/** SPDX-License-Identifier: Apache-2.0 */
import { createUserActionEnginePostgres } from './helpers/userActionEnginePostgres';
import {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
} from './helpers/durableCreateTradeFixture';
import { GASLESS_RELAYER_BROADCAST_LOCK_KEY } from '../src/core/gaslessRelayerBroadcastLock';
import { GatewayError } from '../src/errors';

const suite = process.env.SETTLEMENT_ACTIVITY_DATABASE_URL ? describe : describe.skip;
suite('durable command external-call boundary', () => {
  test('a local pause after the fence leaves no ambiguous signing work', async () => {
    const database = await createUserActionEnginePostgres();
    const pool = database.runtime!;
    const send = jest.fn(async () => {
      throw new Error('Unexpected signing');
    });
    const { commands, runtime, service } = localQueue(pool, send);
    const guard = service as unknown as { assertBroadcastOpen(action: string): void };
    let paused = false;
    jest.spyOn(guard, 'assertBroadcastOpen').mockImplementation(() => {
      if (paused) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Broadcast paused', {
          reason: 'operator_kill_switch',
        });
      }
    });
    const beginSigning = commands.beginSigning.bind(commands);
    jest.spyOn(commands, 'beginSigning').mockImplementation(async (claim) => {
      await beginSigning(claim);
      paused = true;
    });
    try {
      await expect(service.executeCreateTrade(await makeDurableTrade(pool))).rejects.toMatchObject({
        details: { reason: 'command_wait_elapsed' },
      });
      await runtime.runOnce();
      expect(send).not.toHaveBeenCalled();
      expect(await commands.queueStatus()).toMatchObject({ pending: 1, untracked: false });
      const attempts = await pool.query(
        'SELECT event_type, reason, generation FROM gasless_create_trade_attempts ORDER BY event_id',
      );
      expect(attempts.rows.slice(-2)).toEqual([
        { event_type: 'signing', reason: null, generation: '1' },
        { event_type: 'retry_scheduled', reason: 'signer_not_invoked', generation: '1' },
      ]);
      paused = false;
      await expect(
        service.executeCreateTrade(await makeDurableTrade(pool, 'b')),
      ).rejects.toMatchObject({ details: { reason: 'command_wait_elapsed' } });
      expect(await commands.claim()).toMatchObject({ input: { requestId: 'gasless-b' } });
    } finally {
      await runtime.stop();
      await database.close();
      jest.restoreAllMocks();
    }
  }, 30_000);

  test.each(['readiness probe', 'signing request'])(
    '%s refusal respects the signing boundary',
    async (stage) => {
      const database = await createUserActionEnginePostgres();
      const pool = database.runtime!;
      const refusal = Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
      const send = jest.fn(async () => {
        throw refusal;
      });
      const beforeSigning = stage === 'readiness probe';
      const { commands, runtime, service } = localQueue(pool, send, 10, {
        checkSignerReadiness: async () => {
          if (beforeSigning) throw refusal;
        },
      });
      try {
        const input = await makeDurableTrade(pool);
        await expect(service.executeCreateTrade(input)).rejects.toMatchObject({
          details: { reason: 'command_wait_elapsed' },
        });
        await runtime.runOnce();
        expect(send).toHaveBeenCalledTimes(beforeSigning ? 0 : 1);
        const attempts = await pool.query(
          'SELECT event_type FROM gasless_create_trade_attempts ORDER BY event_id',
        );
        expect(attempts.rows.map(({ event_type }) => event_type)).toEqual(
          beforeSigning
            ? ['accepted', 'claimed', 'retry_scheduled']
            : ['accepted', 'claimed', 'signing', 'unknown'],
        );
        expect(await commands.queueStatus()).toMatchObject({
          pending: beforeSigning ? 1 : 0,
          untracked: !beforeSigning,
        });
        if (!beforeSigning) {
          await runtime.runOnce();
          await expect(service.executeCreateTrade(input)).rejects.toMatchObject({
            details: { reason: 'signing_outcome_unknown' },
          });
          expect(send).toHaveBeenCalledTimes(1);
        }
      } finally {
        await runtime.stop();
        await database.close();
      }
    },
    30_000,
  );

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
