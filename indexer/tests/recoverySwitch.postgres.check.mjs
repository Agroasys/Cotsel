import assert from 'node:assert/strict';
import test from 'node:test';
import { hash, withIndexerChain } from './processorFixture.mjs';

const recovery = process.env.RECOVERY_INDEXER_DIRECTORY;
assert.ok(recovery, 'Supply the compiled indexer from the pinned recovery source');

test(
  'both release binaries preserve coverage through rollback, fork replacement and replay',
  { timeout: 120000 },
  async () => {
    await withIndexerChain(async ({ chain, owner, start, reached, count, rewind, checkpoint }) => {
      chain.head = 7;
      chain.events.set(6, [hash('original')]);
      let service = await start();
      await service.until(reached(6), 'original confirmed block');
      await service.stop();

      chain.head = 9;
      chain.events.set(8, [hash('recovery')]);
      chain.events.set(9, [hash('orphan')]);
      service = await start(recovery);
      await service.until(
        async () => (await count('squid_processor.hot_block')) === 1,
        'recovery hot block',
      );
      await service.stop();
      assert.equal(await count('system_event WHERE block_number=9'), 1);

      chain.forks.set(9, 'b');
      chain.events.delete(9);
      service = await start();
      assert.equal(await service.status('ready'), 503);
      assert.equal(await service.status('coverage'), 503);
      chain.head = 10;
      await service.until(reached(9), 'undo of recovery block');
      await service.stop();
      assert.equal(await count('system_event WHERE block_number=9'), 0);
      assert.equal(await count('squid_processor.hot_block'), 0);
      await rewind(7);
      service = await start();
      await service.until(reached(9), 'replayed confirmed range');
      await service.until(service.ready, 'verified replay');
      assert.equal(await service.status('coverage'), 200);
      const expected = [hash('original') + '-0', hash('recovery') + '-0'].sort();
      for (const table of ['system_event', 'indexer_event_identity']) {
        const { rows } = await owner.query('SELECT id FROM ' + table);
        assert.deepEqual(rows.map((row) => row.id).sort(), expected);
      }
      assert.equal(await count('indexer_quarantined_log'), 0);
      await service.stop();
      const before = await checkpoint();
      chain.head = 11;
      chain.events.set(10, [hash('unknown event')]);
      chain.unknown.add(10);
      service = await start(recovery);
      assert.notEqual((await service.exited()).code, 0);
      assert.deepEqual(await checkpoint(), before);
      assert.equal(
        await count("indexer_quarantined_log WHERE block_number=10 AND reason='UNDECODABLE'"),
        1,
      );
    });
  },
);

test('the pinned recovery process refuses an incident database', { timeout: 120000 }, async () => {
  await withIndexerChain(async ({ chain, start, reached, checkpoint }) => {
    chain.head = 9;
    const service = await start();
    await service.until(reached(8), 'checkpoint before the fork');
    const before = await checkpoint();
    chain.forks.set(8, 'b');
    chain.head = 10;
    assert.notEqual((await service.exited()).code, 0);
    chain.forks.clear();
    const old = await start(recovery);
    assert.match((await old.exited()).output, /rebuild required/i);
    assert.deepEqual(await checkpoint(), before);
  });
});
