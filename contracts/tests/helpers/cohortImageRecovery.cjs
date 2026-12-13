/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function runImage(image, environment, input) {
  const name = `cohort-image-${randomUUID()}`;
  // Only the test driver is mounted. Product modules and migrations stay inside the image.
  const args = [
    'run',
    '--rm',
    '-i',
    '--name',
    name,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--add-host=cohort-rpc.local:host-gateway',
    '--mount',
    `type=bind,source=${path.join(__dirname, 'cohortImageProcess.cjs')},target=/proof.cjs,readonly`,
  ];
  for (const [key, value] of Object.entries(environment)) args.push('--env', `${key}=${value}`);
  args.push(image, 'node', '/proof.cjs');
  const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(input));
  let timeout;
  try {
    const code = await Promise.race([
      new Promise((resolve, reject) => {
        child.once('exit', resolve);
        child.once('error', reject);
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Cohort image timed out')), 45_000);
      }),
    ]);
    assert.equal(code, 0, `Image ${image} failed: ${errors}\n${output}`);
    const result = output.split('\n').find((line) => line.startsWith('COHORT_IMAGE_RESULT='));
    assert.ok(result, 'Image did not return authoritative application evidence');
    return JSON.parse(result.slice('COHORT_IMAGE_RESULT='.length));
  } finally {
    clearTimeout(timeout);
    // A timeout must terminate the container, not leave an unobserved financial worker alive.
    if (child.exitCode === null)
      execFileSync('docker', ['rm', '--force', name], { stdio: 'ignore' });
  }
}

module.exports = async function exerciseImageRecovery({
  provider,
  database,
  binding,
  cohorts,
  onProgress,
}) {
  const variables = [
    'COHORT_ORACLE_CURRENT_IMAGE',
    'COHORT_ORACLE_COMPATIBLE_IMAGE',
    'COHORT_GATEWAY_IMAGE',
    'COHORT_RELAYER_IMAGE',
  ];
  const images = Object.fromEntries(
    variables.map((name) => {
      const reference = process.env[name];
      assert.match(
        reference || '',
        /^sha256:[0-9a-f]{64}$/,
        `${name} must pin a local immutable image ID`,
      );
      const metadata = JSON.parse(
        execFileSync('docker', ['image', 'inspect', reference], { encoding: 'utf8' }),
      )[0];
      assert.equal(metadata.Id, reference);
      assert.ok(
        metadata.Config.User && metadata.Config.User !== 'root' && metadata.Config.User !== '0',
      );
      return [name, reference];
    }),
  );
  assert.notEqual(
    images.COHORT_ORACLE_CURRENT_IMAGE,
    images.COHORT_ORACLE_COMPATIBLE_IMAGE,
    'Rollback must replace the current image with a different compatible image',
  );
  const rpcPath = `/${randomUUID()}`;
  const rpc = createServer(async (request, response) => {
    if (request.url !== rpcPath) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      let bytes = '';
      for await (const chunk of request) bytes += chunk;
      const call = async ({ id, method, params }) => {
        try {
          return { jsonrpc: '2.0', id, result: await provider.send(method, params) };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: error.code || -32603, message: error.message },
          };
        }
      };
      const input = JSON.parse(bytes);
      const result = Array.isArray(input) ? await Promise.all(input.map(call)) : await call(input);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result));
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  const environments = (service, port) => ({
    NODE_ENV: 'test',
    COTSEL_ENVIRONMENT: 'local',
    PORT: '3001',
    API_KEY: 'fixture',
    HMAC_SECRET: 'fixture',
    DB_HOST: 'host.docker.internal',
    DB_PORT: database.url.port || '5432',
    DB_NAME: database.databases[service],
    DB_USER: `${database.databases[service]}_app`,
    DB_PASSWORD: 'local-fixture',
    DB_SSL_MODE: 'disable',
    RPC_URL: `http://host.docker.internal:${port}${rpcPath}`,
    RPC_FALLBACK_URLS: `http://cohort-rpc.local:${port}${rpcPath}`,
    CHAIN_ID: '31337',
    ESCROW_ADDRESS: binding.escrowAddress,
    USDC_ADDRESS: binding.tokenAddress,
    INDEXER_GRAPHQL_URL: 'http://127.0.0.1:1/graphql',
    ORACLE_SIGNER_CUSTODY_MODE: 'raw_private_key',
    GATEWAY_RPC_URL: `http://host.docker.internal:${port}${rpcPath}`,
    GATEWAY_CHAIN_ID: '31337',
    GATEWAY_ESCROW_ADDRESS: binding.escrowAddress,
    GATEWAY_USDC_ADDRESS: binding.tokenAddress,
    GATEWAY_NEW_TRADE_INTAKE_PAUSED: 'true',
    GATEWAY_AUTH_BASE_URL: 'http://127.0.0.1:1',
    GATEWAY_INDEXER_GRAPHQL_URL: 'http://127.0.0.1:1/graphql',
    GATEWAY_ALLOW_INSECURE_DOWNSTREAM_AUTH: 'true',
    GATEWAY_GASLESS_EXECUTION_ENABLED: 'false',
    RELAYER_SIGNER_CUSTODY_MODE: 'kms',
    RELAYER_NEW_TRADE_INTAKE_PAUSED: 'true',
    RELAYER_CHAIN_ID: '31337',
    RELAYER_ESCROW_ADDRESS: binding.escrowAddress,
    RELAYER_USDC_ADDRESS: binding.tokenAddress,
    RELAYER_KMS_KEY_ID: 'alias/local-fixture-unused',
    RELAYER_KMS_EXPECTED_ADDRESS: cohorts[0].configuration.signers.relayer,
    RELAYER_API_KEYS_JSON: JSON.stringify({
      id: 'local-fixture',
      secret: 'local-fixture-at-least-thirty-two-bytes',
      active: true,
    }),
  });
  try {
    await new Promise((resolve) => rpc.listen(0, '0.0.0.0', resolve));
    const port = rpc.address().port;
    const stopped = await runImage(images.COHORT_GATEWAY_IMAGE, environments('gateway', port), {
      operation: 'gateway-intake',
    });
    assert.equal(stopped.intakeStopped, true);
    // Intake refusal precedes key access and signing; this does not invoke AWS KMS.
    const refused = await runImage(images.COHORT_RELAYER_IMAGE, environments('relayer', port), {
      operation: 'relayer-intake',
      request: {
        custodyMode: 'kms',
        operation: 'create_trade',
        requestId: 'stopped-cohort-intake',
        signerAddress: cohorts[0].configuration.signers.relayer,
        intentHash: `0x${'1'.repeat(64)}`,
        transaction: {},
        policyContext: {},
      },
    });
    assert.equal(refused.intakeStopped, true);
    const outcomes = [];
    for (const [position, image] of [
      images.COHORT_ORACLE_CURRENT_IMAGE,
      images.COHORT_ORACLE_COMPATIBLE_IMAGE,
    ].entries()) {
      const observed = await runImage(image, environments('oracle', port), {
        operation: 'oracle-execute',
        commandId: `old-cohort-image-service-${position}`,
        triggerType: position === 0 ? 'RELEASE_STAGE_1' : 'CONFIRM_INSPECTION_AVAILABLE_STANDARD',
        oracleAddress: cohorts[0].configuration.signers.oracle,
        binding: {
          ...binding,
          ...(position === 0
            ? {}
            : {
                phase: 'inspection_available_standard',
                supplierPayoutAmount: '0',
                treasuryAccrualAmount: '0',
              }),
        },
      });
      outcomes.push(observed);
      await onProgress(observed, position);
      assert.equal(
        (
          await runImage(images.COHORT_GATEWAY_IMAGE, environments('gateway', port), {
            operation: 'gateway-intake',
          })
        ).intakeStopped,
        true,
      );
    }
    assert.notEqual(outcomes[0].result.txHash, outcomes[1].result.txHash);
    return {
      images,
      outcomes,
      gatewayIntake: stopped,
      relayerIntake: refused,
      boundary:
        'Compiled image modules, fixture driver, synthetic chain and host indexer; not full-stack or managed-custody acceptance',
    };
  } finally {
    rpc.closeAllConnections();
    await new Promise((resolve) => rpc.close(resolve));
  }
};
