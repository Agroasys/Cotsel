import assert from 'node:assert/strict';
import test from 'node:test';
import { inGroups } from '../utils/inGroups';

test('keeps the order of the items and never works on more than one group', async () => {
  let running = 0;
  let most = 0;
  const results = await inGroups([5, 1, 4, 2, 3], 2, async (item) => {
    most = Math.max(most, (running += 1));
    await new Promise((resolve) => setTimeout(resolve, item));
    running -= 1;
    return item * 10;
  });
  assert.deepEqual(results, [50, 10, 40, 20, 30]);
  assert.equal(most, 2);
});

test('starts no further group once `before` refuses or an item fails', async () => {
  for (const failing of ['before', 'work']) {
    const started: number[] = [];
    let groups = 0;
    await assert.rejects(
      inGroups(
        [1, 2, 3, 4, 5],
        2,
        async (item) => {
          started.push(item);
          if (failing === 'work' && item === 2) throw new Error('stop');
        },
        () => {
          groups += 1;
          if (failing === 'before' && groups === 2) throw new Error('stop');
        },
      ),
      /stop/,
    );
    assert.deepEqual(started, [1, 2]);
  }
});
