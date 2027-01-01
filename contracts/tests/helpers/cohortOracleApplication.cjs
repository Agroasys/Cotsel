/** SPDX-License-Identifier: Apache-2.0 */
// Local fixture process: real Oracle execution, SQL dispatch and SDK; no external custody.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
if (require.main === module) {
  const source = path.resolve(process.argv[2]);
  require('ts-node').register({
    project: path.join(source, 'oracle/tsconfig.json'),
    transpileOnly: true,
  });

  process.once('message', async (input) => {
    try {
      const { HDNodeWallet } = require('ethers');
      const fixtureSigner = HDNodeWallet.fromPhrase(
        'test test test test test test test test test test test junk',
        undefined,
        "m/44'/60'/0'/0/7",
      );
      assert.equal(fixtureSigner.address, input.cohorts[0].configuration.signers.oracle);
      process.env.ORACLE_PRIVATE_KEY = fixtureSigner.privateKey;
      const { createContractCohortDirectory } = await import(
        pathToFileURL(path.join(source, 'scripts/lib/contract-cohort-directory.mjs')).href
      );
      const { createContractCohortRoutingServer } = await import(
        pathToFileURL(path.join(source, 'scripts/lib/contract-cohort-routing.mjs')).href
      );
      const { SDKClient } = require(path.join(source, 'oracle/src/blockchain/sdk-client'));
      const { executeTriggerWithRetry } = require(
        path.join(source, 'oracle/src/core/trigger-execution'),
      );
      const { createTrigger } = require(path.join(source, 'oracle/src/database/queries'));
      const { testConnection } = require(path.join(source, 'oracle/src/database/connection'));
      const directory = createContractCohortDirectory(input.cohorts);
      const route = directory.routeExistingTrade(input.identity);
      const sdkClient = new SDKClient(
        process.env.RPC_URL,
        [process.env.RPC_FALLBACK_URLS],
        { custodyMode: 'raw_private_key', privateKey: fixtureSigner.privateKey },
        route.contractAddress,
        process.env.USDC_ADDRESS,
        31337,
      );
      await testConnection();
      const server = createContractCohortRoutingServer(directory);
      server.listen(0, '127.0.0.1', () =>
        process.send({ ready: true, port: server.address().port, route }),
      );
      process.on('message', async (task) => {
        if (task.operation !== 'execute') return;
        try {
          const trigger = await createTrigger({
            actionKey: task.commandId,
            requestId: task.commandId,
            idempotencyKey: task.commandId,
            tradeId: task.binding.tradeId,
            triggerType: task.triggerType,
            requestHash: null,
            fundedBinding: task.binding,
            status: 'PENDING',
          });
          const result = await executeTriggerWithRetry(trigger, task.commandId, {
            sdkClient,
            maxAttempts: 1,
            baseDelayMs: 100,
            // Contract pause is real. Reconciliation-reader acceptance is exercised separately.
            containmentGuard: {
              assertMayProgress: async (tradeId) =>
                assert.equal(await sdkClient.isTradePaused(tradeId), false),
            },
            // One sender runs here. The earlier release does not read this dependency.
            reserveSigner: (work) => work(),
            handleExistingTrigger: () => {
              throw new Error('Fixture unexpectedly retried an owned command');
            },
            notifyTerminalStatus: async () => {},
          });
          assert.equal(result.status, 'SUBMITTED', result.message);
          const finality = await sdkClient.verifyDispatchFinality(
            await sdkClient.getDispatchSignerScope(),
            result.txHash,
          );
          process.send({ result, finality });
        } catch (error) {
          process.send({ error: error.message });
        }
      });
    } catch (error) {
      process.send({ error: error.message });
    }
  });
}
