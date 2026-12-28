import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createProbeServer } from '../lib/probeServer.js';

test('probe server serves the notification backlog without disturbing readiness', async () => {
  const stats = { pending: 1, oldestPendingAgeMs: 5, deadLetters: 0, awaitingEscalation: 0 };
  let failing = false;
  const readiness = async () => ({ ready: true, dependencies: [] });
  const server = createProbeServer({
    readiness,
    notifications: {
      stats: async () => {
        if (failing) throw new Error('postgres://user:secret@db');
        return stats;
      },
      undelivered: async () => [{ id: '1' }],
    },
  });
  const bare = createProbeServer({ readiness });
  const [base, bareBase] = await Promise.all(
    [server, bare].map(async (probe) => {
      await once(probe.listen(0, '127.0.0.1'), 'listening');
      return `http://127.0.0.1:${probe.address().port}`;
    }),
  );
  try {
    const page = await fetch(`${base}/notifications?limit=5`);
    assert.equal(page.status, 200);
    const body = await page.json();
    assert.deepEqual([body.service, body.stats, body.items], ['indexer', stats, [{ id: '1' }]]);
    assert.equal((await fetch(`${base}/notifications?limit=0`)).status, 400);

    failing = true;
    const failed = await fetch(`${base}/notifications`);
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: 'notification_backlog_unavailable' });
    assert.equal((await fetch(`${bareBase}/notifications`)).status, 503);
    assert.equal((await fetch(`${base}/ready`)).status, 200);
  } finally {
    server.close();
    bare.close();
  }
});
