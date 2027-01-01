const test = require('node:test');
const assert = require('node:assert/strict');
const { readNotificationBacklog } = require('../dist/index.js');

const stats = { pending: 2, oldestPendingAgeMs: 10, deadLetters: 0, awaitingEscalation: 0 };
function dispatcher(rows = []) {
  const pages = [];
  return {
    pages,
    stats: async () => stats,
    undelivered: async (page) => {
      pages.push(page);
      return rows;
    },
  };
}
const read = (source, query) =>
  readNotificationBacklog('oracle', source, new URLSearchParams(query));

test('returns one bounded page and says whether more exist', async () => {
  const source = dispatcher([{ id: '3' }, { id: '2' }]);
  const { status, body } = await read(source, 'limit=1&offset=4');
  assert.equal(status, 200);
  assert.deepEqual(source.pages, [{ limit: 2, offset: 4 }]);
  assert.deepEqual(body.items, [{ id: '3' }]);
  assert.deepEqual(body.pagination, { limit: 1, offset: 4, hasMore: true });
  assert.deepEqual(body.stats, stats);
});

test('refuses an unbounded or malformed page before reading', async () => {
  for (const query of ['limit=0', 'limit=201', 'limit=1e2', 'offset=-1', 'offset=x', 'limit=']) {
    const source = dispatcher();
    assert.equal((await read(source, query)).status, 400);
    assert.equal(source.pages.length, 0);
  }
});
