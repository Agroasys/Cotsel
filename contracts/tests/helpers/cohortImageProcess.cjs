/** SPDX-License-Identifier: Apache-2.0 */
// Mounted test driver only. All application modules come from the immutable image.
const assert = require('node:assert/strict');
const path = require('node:path');
const root = '/app';
const load = (component, name) => require(path.join(root, component, 'dist', name));

async function main(input) {
  assert.notEqual(process.getuid(), 0, 'Run the image as its declared non-root user');
  if (input.operation === 'gateway-intake') {
    const { SettlementService } = load('gateway', 'core/settlementService');
    const { loadConfig } = load('gateway', 'config/env');
    const { createPostgresSettlementStore } = load('gateway', 'core/settlementStore');
    const { createServicePool } = require('/app/shared-db');
    const pool = createServicePool({
      serviceName: 'gateway',
      connectionRole: 'runtime',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      runtimeDbUser: process.env.DB_USER,
      sslMode: 'disable',
    });
    try {
      const config = loadConfig();
      assert.equal(config.newTradeIntakePaused, true);
      const service = new SettlementService(config, createPostgresSettlementStore(pool));
      await assert.rejects(
        service.createHandoff({ phase: 'gasless_create_trade' }),
        (error) => error.statusCode === 503 && error.details.reason === 'new_trade_intake_paused',
      );
      const commands = await pool.query(
        'SELECT COUNT(*)::int AS count FROM gasless_create_trade_commands',
      );
      assert.equal(commands.rows[0].count, 0);
      return { intakeStopped: true, commands: 0, nonRoot: true };
    } finally {
      await pool.end();
    }
  }
  if (input.operation === 'relayer-intake') {
    const { validateSigningRequest } = load('relayer', 'signingPolicy');
    const { loadRelayerConfig } = load('relayer', 'config');
    const config = loadRelayerConfig();
    assert.equal(config.newTradeIntakePaused, true);
    assert.throws(
      () => validateSigningRequest(input.request, config),
      (error) => error.statusCode === 503 && error.code === 'NEW_TRADE_INTAKE_PAUSED',
    );
    return { intakeStopped: true, nonRoot: true };
  }
  assert.equal(input.operation, 'oracle-execute');
  const { HDNodeWallet } = require('/app/oracle/node_modules/ethers');
  const signer = HDNodeWallet.fromPhrase(
    'test test test test test test test test test test test junk',
    undefined,
    "m/44'/60'/0'/0/7",
  );
  assert.equal(signer.address.toLowerCase(), input.oracleAddress.toLowerCase());
  process.env.ORACLE_PRIVATE_KEY = signer.privateKey;
  const { SDKClient } = load('oracle', 'blockchain/sdk-client');
  const { executeTriggerWithRetry } = load('oracle', 'core/trigger-execution');
  const { createTrigger } = load('oracle', 'database/queries');
  const { testConnection, closeConnection } = load('oracle', 'database/connection');
  const client = new SDKClient(
    process.env.RPC_URL,
    [process.env.RPC_FALLBACK_URLS],
    { custodyMode: 'raw_private_key', privateKey: signer.privateKey },
    input.binding.escrowAddress,
    input.binding.tokenAddress,
    31337,
  );
  try {
    await testConnection();
    const fundedBinding = input.binding;
    const trigger = await createTrigger({
      actionKey: input.commandId,
      requestId: input.commandId,
      idempotencyKey: input.commandId,
      tradeId: fundedBinding.tradeId,
      triggerType: input.triggerType,
      requestHash: null,
      fundedBinding,
      status: 'PENDING',
    });
    const result = await executeTriggerWithRetry(trigger, input.commandId, {
      sdkClient: client,
      maxAttempts: 1,
      baseDelayMs: 100,
      // Reconciliation-reader acceptance remains separate, as in the source-process proof.
      containmentGuard: {
        assertMayProgress: async (tradeId) =>
          assert.equal(await client.isTradePaused(tradeId), false),
      },
      handleExistingTrigger: () => {
        throw new Error('Unexpected retry of an owned command');
      },
      notifyTerminalStatus: async () => {},
    });
    assert.equal(result.status, 'SUBMITTED', result.message);
    const finality = await client.verifyDispatchFinality(
      await client.getDispatchSignerScope(),
      result.txHash,
    );
    return { result, finality, nonRoot: true };
  } finally {
    await closeConnection();
  }
}

if (require.main === module) {
  let bytes = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    bytes += chunk;
  });
  process.stdin.on('end', () =>
    main(JSON.parse(bytes)).then(
      (result) => {
        process.stdout.write(`COHORT_IMAGE_RESULT=${JSON.stringify(result)}\n`);
        process.exit(0);
      },
      (error) => {
        process.stderr.write(`${error.stack}\n`);
        process.exit(1);
      },
    ),
  );
}
