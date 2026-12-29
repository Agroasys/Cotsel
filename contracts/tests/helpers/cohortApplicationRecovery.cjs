/** SPDX-License-Identifier: Apache-2.0 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');

const finalizedDispatches = async (database) =>
  (
    await database.pools.oracle.query(
      'SELECT * FROM oracle_triggers WHERE dispatch_finality_evidence IS NOT NULL ORDER BY id',
    )
  ).rows;

/** The start check of every service with new migrations, from the given source, on the migrated databases. */
async function assertServicesAccept(source, database) {
  const { assertMigrationHistory } = require(path.join(source, 'shared-db/migrate'));
  for (const service of ['gateway', 'oracle', 'reconciliation', 'relayer', 'treasury'])
    await assertMigrationHistory({
      pool: database.pools[service],
      serviceName: service,
      manifestPath: path.join(source, service, 'src/database/migrations.json'),
    });
  const indexer = require(path.join(source, 'indexer/migrate'));
  indexer.validateIndexerHistory(
    indexer.loadIndexerMigrationManifest(path.join(source, 'indexer/db/migrations.json')),
    await indexer.loadIndexerHistory(database.pools.indexer),
    { requireAll: true },
  );
}

/** Squash merges retain the tested source without making the fixture commit an ancestor. */
function requireCommit(root, commit) {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: root, stdio: 'ignore' });
  } catch {
    execFileSync('git', ['fetch', '--no-tags', 'origin', commit], { cwd: root });
  }
}

/** A release from before the order migrations must refuse the migrated database, whatever it holds. */
async function assertEarlierReleaseRefuses(root, database) {
  const earlierCommit = 'ac89b34e6e72e32565b867756e5156f0f09dbf6e';
  requireCommit(root, earlierCommit);
  const read = (file) =>
    execFileSync('git', ['show', `${earlierCommit}:oracle/src/database/${file}`], { cwd: root });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-earlier-'));
  try {
    const manifest = read('migrations.json');
    const manifestPath = path.join(folder, 'migrations.json');
    fs.writeFileSync(manifestPath, manifest);
    for (const { file } of JSON.parse(manifest).migrations) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), read(file));
    }
    const { assertMigrationHistory } = require(path.join(root, 'shared-db/migrate'));
    await assert.rejects(
      assertMigrationHistory({ pool: database.pools.oracle, serviceName: 'oracle', manifestPath }),
      /Applied migration 202612230001 is missing from the manifest/,
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

const LINKED_PACKAGES = [
  'notifications',
  'sdk',
  'shared-db',
  'shared-edge',
  'shared-http',
  'shared-telemetry',
];

/** Shares the installed external packages. The packages of this repository come from the checkout. */
function linkDependencies(root, checkout, name) {
  const installed = path.join(root, name, 'node_modules');
  const target = path.join(checkout, name, 'node_modules');
  if (!fs.existsSync(installed)) return;
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(installed)) {
    if (entry !== '@agroasys') {
      fs.symlinkSync(path.join(installed, entry), path.join(target, entry));
      continue;
    }
    fs.mkdirSync(path.join(target, entry));
    for (const own of fs.readdirSync(path.join(installed, entry)))
      fs.symlinkSync(path.join(checkout, own), path.join(target, entry, own), 'dir');
  }
}

module.exports = async function exerciseApplicationRecovery({
  root,
  provider,
  cohorts,
  database,
  binding,
  onProgress,
}) {
  // The recovery release: the preceding main with the migration files of this release.
  const compatibleCommit = '34e42a91966e5c5ef415baf42294e2f8c4dabeeb';
  requireCommit(root, compatibleCommit);
  await assertEarlierReleaseRefuses(root, database);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-application-'));
  const checkout = path.join(temporary, 'compatible');
  let added = false;
  let child;
  // Two loopback hostnames share one synthetic chain. This is not independent provider acceptance.
  const rpc = createServer(async (request, response) => {
    try {
      let bytes = '';
      for await (const chunk of request) bytes += chunk;
      const input = JSON.parse(bytes);
      const call = async (entry) => {
        try {
          return {
            jsonrpc: '2.0',
            id: entry.id,
            result: await provider.send(entry.method, entry.params),
          };
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id: entry.id,
            error: { code: error.code || -32603, message: error.message },
          };
        }
      };
      const result = Array.isArray(input) ? await Promise.all(input.map(call)) : await call(input);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result));
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  const nextMessage = () =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Cohort application did not answer'));
      }, 30000);
      const answer = (message) => {
        cleanup();
        message.error ? reject(new Error(message.error)) : resolve(message);
      };
      const exited = (code) => {
        cleanup();
        reject(new Error(`Cohort application exited ${code}`));
      };
      function cleanup() {
        clearTimeout(timeout);
        child.off('message', answer);
        child.off('exit', exited);
      }
      child.once('message', answer);
      child.once('exit', exited);
    });
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  };
  try {
    await new Promise((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    const port = rpc.address().port;
    execFileSync('git', ['worktree', 'add', '--detach', checkout, compatibleCommit], {
      cwd: root,
      stdio: 'ignore',
    });
    added = true;
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
    for (const name of ['oracle', 'indexer', ...LINKED_PACKAGES])
      linkDependencies(root, checkout, name);
    for (const name of ['sdk', 'notifications', 'indexer'])
      execFileSync(
        process.execPath,
        [require.resolve('typescript/bin/tsc'), '-p', path.join(checkout, name, 'tsconfig.json')],
        { cwd: checkout, stdio: 'inherit' },
      );
    // Otherwise the packages of this release would hide a defect of the recovery release.
    for (const name of LINKED_PACKAGES)
      assert.equal(
        fs.realpathSync(path.join(checkout, 'oracle/node_modules/@agroasys', name)),
        fs.realpathSync(path.join(checkout, name)),
      );
    // Exercise both compiled indexers on the same restricted database before the Oracle drill.
    execFileSync(process.execPath, ['--test', 'tests/recoverySwitch.postgres.check.mjs'], {
      cwd: path.join(root, 'indexer'),
      env: { ...process.env, RECOVERY_INDEXER_DIRECTORY: path.join(checkout, 'indexer') },
      stdio: 'inherit',
    });
    const identity = { chainId: 31337, contractAddress: binding.escrowAddress, tradeId: '1' };
    const outcomes = [];
    // This release pays first, the recovery release takes over the same trade, then this release returns.
    const steps = [
      { source: root, triggerType: 'RELEASE_STAGE_1', binding },
      {
        source: checkout,
        triggerType: 'CONFIRM_INSPECTION_AVAILABLE_STANDARD',
        binding: {
          ...binding,
          phase: 'inspection_available_standard',
          supplierPayoutAmount: '0',
          treasuryAccrualAmount: '0',
        },
      },
      {
        source: root,
        triggerType: 'FINALIZE_TRADE',
        waitSeconds: 72 * 3600 + 1,
        binding: {
          ...binding,
          phase: 'final_release_after_notice_deadline',
          supplierPayoutAmount: binding.supplierSecondTranche,
          treasuryAccrualAmount: '0',
        },
      },
    ];
    for (const [
      position,
      { source, triggerType, binding: instruction, waitSeconds },
    ] of steps.entries()) {
      if (waitSeconds) {
        await provider.send('evm_increaseTime', [waitSeconds]);
        await provider.send('evm_mine', []);
      }
      await assertServicesAccept(source, database);
      const finalized = await finalizedDispatches(database);
      child = fork(path.join(__dirname, 'cohortOracleApplication.cjs'), [source], {
        cwd: root,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          ...process.env,
          NODE_ENV: 'test',
          COTSEL_ENVIRONMENT: 'local',
          PORT: '3001',
          API_KEY: 'fixture',
          HMAC_SECRET: 'fixture',
          DB_HOST: '127.0.0.1',
          DB_PORT: database.url.port || '5432',
          DB_NAME: database.databases.oracle,
          DB_USER: `${database.databases.oracle}_app`,
          DB_PASSWORD: 'local-fixture',
          DB_SSL_MODE: 'disable',
          RPC_URL: `http://127.0.0.1:${port}`,
          RPC_FALLBACK_URLS: `http://localhost:${port}`,
          CHAIN_ID: '31337',
          ESCROW_ADDRESS: binding.escrowAddress,
          USDC_ADDRESS: binding.tokenAddress,
          INDEXER_GRAPHQL_URL: 'http://127.0.0.1:1/graphql',
          ORACLE_SIGNER_CUSTODY_MODE: 'raw_private_key',
          GATEWAY_NEW_TRADE_INTAKE_PAUSED: 'true',
          RELAYER_NEW_TRADE_INTAKE_PAUSED: 'true',
        },
      });
      const ready = nextMessage();
      child.send({ cohorts, identity });
      const started = await ready;
      const origin = `http://127.0.0.1:${started.port}`;
      assert.equal((await fetch(`${origin}/v1/intake`)).status, 503);
      assert.equal((await fetch(`${origin}/v1/intake`, { method: 'POST' })).status, 405);
      const route = await (
        await fetch(`${origin}/v1/cohorts/31337/${binding.escrowAddress}/trades/1`)
      ).json();
      assert.equal(route.contractAddress.toLowerCase(), binding.escrowAddress.toLowerCase());
      const result = nextMessage();
      child.send({
        operation: 'execute',
        commandId: `old-cohort-service-${position}`,
        triggerType,
        binding: instruction,
      });
      const observed = await result;
      outcomes.push(observed);
      await onProgress(observed, position);
      await stop();
      // No version may change the record of a payment that is already final.
      assert.deepEqual((await finalizedDispatches(database)).slice(0, finalized.length), finalized);
      assert.equal((await finalizedDispatches(database)).length, position + 1);
    }
    assert.equal(new Set(outcomes.map(({ result }) => result.txHash)).size, steps.length);
    return outcomes;
  } finally {
    await stop();
    rpc.closeAllConnections();
    await new Promise((resolve) => rpc.close(resolve));
    if (added)
      execFileSync('git', ['worktree', 'remove', '--force', checkout], {
        cwd: root,
        stdio: 'ignore',
      });
    fs.rmSync(temporary, { recursive: true, force: true });
  }
};
