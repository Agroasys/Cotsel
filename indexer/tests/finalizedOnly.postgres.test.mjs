import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { dockerAvailable, localPostgres } from './batchFixture.mjs';
import { hash, withIndexerChain } from './processorFixture.mjs';

test(
  'the indexer keeps only confirmed blocks across a restart and a tip reorganization',
  { skip: !dockerAvailable && !localPostgres, timeout: 120_000 },
  async () => {
    await withIndexerChain(async ({ owner, chain, start, count, checkpoint, reached, rewind }) => {
      let indexer;
      // An earlier release left an unconfirmed block with a projection row.
      await owner.query(`INSERT INTO squid_processor.status(id, height, hash, nonce)
          VALUES (0, 6, '${chain.blockHash(6)}', 0)
          ON CONFLICT (id) DO UPDATE SET height = excluded.height, hash = excluded.hash`);
      await owner.query(`INSERT INTO squid_processor.hot_block VALUES (7, '${hash('stale')}')`);
      await owner.query(`INSERT INTO squid_processor.hot_change_log VALUES
          (7, 0, '{"kind":"sentinel"}'),
          (7, 1, '{"kind":"insert","table":"overview_snapshot","id":"stale"}')`);
      await owner.query(`INSERT INTO overview_snapshot (id, total_trades, locked_trades,
          stage1_trades, stage2_trades, completed_trades, disputed_trades, cancelled_trades,
          last_processed_block, last_indexed_at) VALUES ('stale', 9, 9, 0, 0, 0, 0, 0, 7, now())`);

      const event = hash('escrow event');
      await assert.rejects(rewind(6), /unconfirmed block/);
      assert.equal(await count('squid_processor.hot_block'), 1);
      chain.head = 7;
      indexer = await start();
      assert.equal(await indexer.status('health'), 200);
      assert.equal(await indexer.status('ready'), 503);
      assert.equal(await indexer.status('coverage'), 503);
      chain.head = 10;
      chain.events.set(10, [event]);
      await indexer.until(reached(9), 'the confirmed checkpoint');
      await indexer.until(indexer.ready, 'readiness');
      await delay(500);
      assert.equal(await count('squid_processor.hot_block'), 0);
      assert.equal(await count('indexer_event_identity'), 0, 'the tip is not confirmed');
      assert.equal(await count("overview_snapshot WHERE id = 'stale'"), 0);

      // The confirmed height equals the checkpoint, so there is nothing to process yet.
      await indexer.stop();
      indexer = await start();
      await indexer.until(indexer.ready, 'readiness after a caught-up restart');
      await delay(1000);
      await indexer.until(indexer.ready, 'a running caught-up indexer');

      // The tip moves to another fork and the event lands one block later.
      chain.forks.set(10, 'b');
      chain.events.delete(10);
      chain.events.set(11, [event]);
      chain.head = 12;
      await indexer.until(reached(11), 'the checkpoint after the reorganization');
      assert.equal((await checkpoint()).hash, chain.blockHash(11));
      const { rows } = await owner.query('SELECT id FROM indexer_event_identity');
      assert.deepEqual(rows, [{ id: `${event}-0` }]);
      assert.equal(await count('system_event WHERE block_number = 11'), 1);
      assert.equal(await count('indexer_quarantined_log'), 0);

      await indexer.stop();
      await assert.rejects(rewind(13), /cannot advance/);
      await assert.rejects(rewind(4), /deployment block/);
      assert.equal((await checkpoint()).height, 11);
      await rewind(10);
      await assert.rejects(rewind(8), /already pending/);
      assert.deepEqual(await checkpoint(), { height: 9, hash: '0x' });
      chain.head = 13;
      indexer = await start();
      await indexer.until(reached(12), 'the replay after a rewind');
      assert.equal(await count('system_event WHERE block_number = 11'), 1);
    });
  },
);

test(
  'a reorganization deeper than the confirmation depth stops a running indexer before it writes',
  { skip: !dockerAvailable && !localPostgres, timeout: 120_000 },
  async () => {
    await withIndexerChain(async ({ owner, chain, start, rewind }) => {
      let indexer;
      const stored = async () => ({
        checkpoint: (await owner.query('SELECT height, hash FROM squid_processor.status')).rows[0],
        events: (await owner.query('SELECT id FROM system_event ORDER BY id')).rows,
      });
      chain.head = 10;
      chain.events.set(9, [hash('orphan')]);
      indexer = await start();
      await indexer.until(async () => (await stored()).checkpoint?.height === 9, 'block 9');
      const before = await stored();
      assert.deepEqual(before.events, [{ id: `${hash('orphan')}-0` }]);

      // Two blocks are replaced while the process runs, then the chain moves on.
      for (const height of [9, 10]) chain.forks.set(height, 'b');
      chain.events.set(9, [hash('replacement')]);
      chain.head = 13;
      const live = await indexer.exited();
      assert.notEqual(live.code, 0);
      assert.match(live.output, /left the chain|hash does not match the chain/);
      assert.deepEqual(await stored(), before);
      const alerts = await owner.query('SELECT dedup_key, severity FROM notification_outbox');
      assert.deepEqual(alerts.rows, [
        { dedup_key: 'indexer:poison:chain-diverged', severity: 'critical' },
      ]);

      // Even a switch back to the former RPC view cannot release an incident.
      chain.forks.clear();
      await assert.rejects(rewind(9), /rebuild required/i);
      indexer = await start();
      const restarted = await indexer.exited();
      assert.notEqual(restarted.code, 0);
      assert.match(restarted.output, /rebuild required/i);
      assert.deepEqual(await stored(), before);
    });
  },
);

test(
  'a stopped pipeline cannot erase evidence of a fork with a rewind',
  { skip: !dockerAvailable && !localPostgres, timeout: 120000 },
  async () => {
    await withIndexerChain(async ({ chain, start, reached, checkpoint, rewind }) => {
      chain.head = 9;
      const service = await start();
      await service.until(reached(8), 'checkpoint before the fork');
      await service.stop();
      const before = await checkpoint();
      chain.forks.set(8, 'b');
      await assert.rejects(rewind(7), /hash does not match/);
      assert.deepEqual(await checkpoint(), before);
      const boot = await start();
      assert.match((await boot.exited()).output, /hash does not match/);
      chain.forks.clear();
      await assert.rejects(rewind(7), /rebuild required/i);
    });
  },
);

test(
  'an indexer killed between its writes and its checkpoint leaves neither, and repeats the block once',
  { skip: !dockerAvailable && !localPostgres, timeout: 120_000 },
  async () => {
    await withIndexerChain(async ({ owner, chain, start, count, checkpoint, reached }) => {
      chain.head = 7;
      let indexer = await start();
      await indexer.until(reached(6), 'the first checkpoint');

      // The checkpoint is the last write of a batch. This lock lets every write before it happen, then holds it.
      const lock = await owner.connect();
      const waiting = async () =>
        (
          await owner.query(
            `SELECT count(*)::int AS n FROM pg_locks JOIN pg_stat_activity USING (pid)
             WHERE NOT granted AND usename = 'cotsel_indexer_app' AND datname = current_database()`,
          )
        ).rows[0].n === 1;
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT 1 FROM squid_processor.status FOR UPDATE');
        chain.events.set(8, [hash('first'), hash('second')]);
        chain.head = 9;
        await indexer.until(waiting, 'the checkpoint write');
        await indexer.stop();
        await lock.query('ROLLBACK');
      } finally {
        lock.release();
      }
      const released = async () =>
        (
          await owner.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE usename = 'cotsel_indexer_app' AND datname = current_database()`,
          )
        ).rows[0].n === 0;
      for (let attempt = 0; !(await released()) && attempt < 200; attempt += 1) await delay(50);
      assert.equal(await released(), true, 'the killed indexer has no open transaction');
      assert.equal((await checkpoint()).height, 6);
      assert.equal(await count('system_event'), 0);
      assert.equal(await count('indexer_event_identity'), 0);

      indexer = await start();
      await indexer.until(reached(8), 'the repeated block');
      const { rows } = await owner.query('SELECT id FROM system_event ORDER BY id');
      assert.deepEqual(
        rows,
        [`${hash('first')}-0`, `${hash('second')}-1`].sort().map((id) => ({ id })),
      );
      assert.equal(await count('indexer_event_identity'), 2);
    });
  },
);
