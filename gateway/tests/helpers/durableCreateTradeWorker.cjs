/** SPDX-License-Identifier: Apache-2.0 */
require('ts-node/register/transpile-only');
const { Pool } = require('pg');
const {
  localQueue,
  makeDurableTrade,
  recordLocalTransaction,
} = require('./durableCreateTradeFixture');
const { createPostgresSettlementStore } = require('../../src/core/settlementStore');
const { SettlementCallbackDispatcher } = require('../../src/core/settlementCallbackDispatcher');
const { config } = require('./gaslessManagedSignerFixtures');

async function run() {
  const [database, port, boundary, callbackUrl] = process.argv.slice(2);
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
  if (boundary === 'callback_acknowledgement') {
    const store = createPostgresSettlementStore(pool);
    store.markCallbackDelivered = async () => {
      process.send({ boundary });
      return new Promise(() => {});
    };
    const dispatcher = new SettlementCallbackDispatcher(
      {
        ...config,
        settlementCallbackEnabled: true,
        settlementCallbackUrl: callbackUrl,
        settlementCallbackApiKey: 'fixture-key',
        settlementCallbackApiSecret: 'fixture-secret',
      },
      store,
      { now: () => new Date('2100-01-01T00:00:00.000Z') },
    );
    await dispatcher.processDueDeliveries();
    return;
  }
  const worker = localQueue(
    pool,
    async (input) => {
      if (boundary !== 'signing') {
        const evidence = await recordLocalTransaction(pool, input);
        if (boundary === 'broadcast') {
          const response = await fetch(callbackUrl, {
            method: 'POST',
            body: JSON.stringify({ transactionHash: evidence.txHash }),
          });
          if (!response.ok) throw new Error('Local RPC fixture rejected the broadcast');
        }
        if (boundary === 'confirmation') {
          await evidence.recorder.markConfirmationPending(evidence.txHash);
        }
      }
      // IPC establishes exactly which local worker boundary was reached before termination.
      process.send({ boundary, requestId: input.requestId });
      return new Promise(() => {});
    },
    10,
    {
      leaseSeconds: 1,
      ...(boundary === 'before_signing'
        ? {
            simulateCreateTrade: async () => {
              process.send({ boundary });
              return new Promise(() => {});
            },
          }
        : {}),
    },
  );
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
