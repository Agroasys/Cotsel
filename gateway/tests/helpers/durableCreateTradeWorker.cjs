/** SPDX-License-Identifier: Apache-2.0 */
require('ts-node/register/transpile-only');
const { Pool } = require('pg');
const {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
} = require('./durableCreateTradeFixture');

async function run() {
  const [database, port, boundary] = process.argv.slice(2);
  if (!process.send || !/^ua_[0-9a-f]{32}$/.test(database) || !/^\d+$/.test(port)) {
    throw new Error('Expected a disposable local PostgreSQL fixture');
  }
  const pool = new Pool({
    host: '127.0.0.1',
    port: Number(port),
    database,
    user: database,
    password: 'local-test-only',
    options: '-c app.service_name=gateway',
  });
  const worker = localQueue(pool, async (input) => {
    if (boundary !== 'signing') {
      const evidence = await recordLocalTransaction(pool, input);
      if (boundary === 'confirmation') {
        await evidence.recorder.markConfirmationPending(evidence.txHash);
      }
    }
    // IPC establishes exactly which local worker boundary was reached before termination.
    process.send({ boundary, requestId: input.requestId });
    return new Promise(() => {});
  });
  if (boundary === 'before_dequeue') {
    const input = await makeDurableTrade(pool);
    try {
      await worker.service.executeCreateTrade(input);
    } catch (error) {
      if (error?.details?.reason !== 'command_wait_elapsed') throw error;
      process.send({ boundary, handoffId: input.handoffId, requestId: input.requestId });
      await new Promise(() => {});
      return;
    }
    throw new Error('Expected a durable admission without a running worker');
  }
  await worker.runtime.runOnce();
  await pool.end();
}

run().catch((error) => {
  process.send?.({ failure: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
