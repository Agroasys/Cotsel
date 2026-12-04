import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createContractCohortDirectory } from '../lib/contract-cohort-directory.mjs';
import { materializeContractCohort } from '../lib/contract-cohort-materializer.mjs';
import { loadStrictRuntimeEnv, parseStrictEnv } from '../lib/strict-runtime-env.mjs';
import { sha256Bytes } from '../lib/cohort-archive-object.mjs';
import { cohortRollbackFixture } from './helpers/cohortRollbackFixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const docker =
  spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' }).status ===
  0;

test(
  'materializes actual pinned Compose files privately, preserving credentials and refusing profile or ABI drift',
  { skip: !docker, timeout: 180_000 },
  async () => {
    const temporary = mkdtempSync(path.join(root, '.cohort-materialization-'));
    const checkout = path.join(temporary, 'candidate');
    const git = (args) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    let added = false;
    let preparedFile;
    let containerAttempted = false;
    try {
      git(['worktree', 'add', '--detach', checkout, 'HEAD']);
      added = true;
      const fixture = cohortRollbackFixture();
      const inputs = [];
      for (const source of Object.values(fixture.record.cohorts))
        inputs.push({
          manifest: JSON.parse((await fixture.readObject(source.manifest.object)).toString()),
          configuration: JSON.parse(
            (await fixture.readObject(source.configuration.object)).toString(),
          ),
        });
      const artifact = JSON.parse(
        readFileSync(path.join(checkout, 'indexer/src/abi/AgroasysEscrow.json'), 'utf8'),
      );
      const abiBytes = Buffer.from(JSON.stringify(artifact.abi));
      inputs[0].manifest.contract.abiSha256 = sha256Bytes(abiBytes);
      const c = inputs[0].configuration;
      c.namespace = `unit-${randomBytes(6).toString('hex')}`;
      const values = parseStrictEnv(
        readFileSync(path.join(checkout, 'scripts/tests/fixtures/runtime.env'), 'utf8'),
      );
      for (const prefix of ['GATEWAY', 'ORACLE', 'TREASURY', 'RECONCILIATION', 'RELAYER']) {
        values.set(`${prefix}_CHAIN_ID`, String(c.chainId));
        values.set(`${prefix}_ESCROW_ADDRESS`, c.contractAddress);
        values.set(`${prefix}_USDC_ADDRESS`, c.tokenAddress);
      }
      for (const component of [
        'auth',
        'gateway',
        'oracle',
        'treasury',
        'ricardian',
        'reconciliation',
        'indexer',
      ])
        values.set(`${component.toUpperCase()}_DB_NAME`, c.databases[component]);
      values.set('INDEXER_CHAIN_ID', String(c.chainId));
      values.set('INDEXER_CONTRACT_ADDRESS', c.contractAddress);
      values.set('INDEXER_START_BLOCK', String(inputs[0].manifest.contract.deploymentBlock));
      values.set('ORACLE_KMS_EXPECTED_ADDRESS', c.signers.oracle);
      values.set('RELAYER_KMS_EXPECTED_ADDRESS', c.signers.relayer);
      values.set('ORACLE_SIGNER_CUSTODY_MODE', 'kms');
      values.set('ORACLE_PRIVATE_KEY', '');
      values.set('GATEWAY_GASLESS_MANAGED_SIGNER_URL', c.endpoints.relayer);
      values.set('GATEWAY_NEW_TRADE_INTAKE_PAUSED', 'true');
      values.set('RELAYER_NEW_TRADE_INTAKE_PAUSED', 'true');
      const secret = 'local-only-$literal-fixture';
      values.set('ORACLE_HMAC_SECRET', secret);
      values.set('POSTGRES_PASSWORD', secret);
      values.set('RELAYER_DB_RUNTIME_USER', 'cotsel_relayer_app');
      values.set('RELAYER_DB_MIGRATION_USER', 'cotsel_relayer_migrator');
      values.set('RELAYER_DB_RUNTIME_PASSWORD', 'local-runtime-$literal');
      values.set('RELAYER_DB_MIGRATION_PASSWORD', 'local-migration-$literal');
      const envFile = path.join(temporary, 'incident.env');
      writeFileSync(
        envFile,
        [...values].map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n',
        { mode: 0o600 },
      );
      c.runtimeConfigurationSha256 = loadStrictRuntimeEnv({
        envFile,
        schemaFile: path.join(checkout, '.env.runtime.example'),
      }).redactedConfigSha256;
      const cohort = createContractCohortDirectory(inputs).cohorts[0];
      const outputDirectory = path.join(temporary, 'prepared');
      const prepared = materializeContractCohort(cohort, {
        checkout,
        envFile,
        outputDirectory,
        abiBytes,
      });
      preparedFile = prepared.composeFile;
      assert.equal(prepared.deploymentPerformed, false);
      assert.equal(statSync(outputDirectory).mode & 0o777, 0o700);
      assert.equal(statSync(prepared.composeFile).mode & 0o777, 0o600);
      const render = spawnSync(
        'docker',
        [
          'compose',
          '-f',
          prepared.composeFile,
          '--profile',
          'runtime',
          '--profile',
          'signer',
          'config',
          '--format',
          'json',
        ],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      );
      assert.equal(
        render.status,
        0,
        'Prepared Compose model must render without fetching or starting images',
      );
      const model = JSON.parse(render.stdout);
      assert.equal(model.services.oracle.environment.ESCROW_ADDRESS, c.contractAddress);
      assert.equal(model.services.gateway.environment.GATEWAY_NEW_TRADE_INTAKE_PAUSED, 'true');
      assert.equal(model.services['relayer-migrate'].environment.DB_NAME, c.databases.relayer);
      assert.ok(Object.values(model.services).every((service) => !service.build && !service.ports));
      const image = model.services.postgres.image;
      if (spawnSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }).status !== 0)
        assert.equal(
          spawnSync('docker', ['pull', image], { encoding: 'utf8', timeout: 45_000 }).status,
          0,
          'Pinned disposable PostgreSQL image is required',
        );
      containerAttempted = true;
      const created = spawnSync(
        'docker',
        [
          'compose',
          '-f',
          preparedFile,
          '--profile',
          'runtime',
          'create',
          '--no-build',
          '--pull',
          'never',
          'postgres',
        ],
        { encoding: 'utf8', timeout: 15_000 },
      );
      assert.equal(created.status, 0, 'Create the isolated fixture without starting any process');
      const id = execFileSync('docker', ['compose', '-f', preparedFile, 'ps', '-aq', 'postgres'], {
        encoding: 'utf8',
      }).trim();
      const environment = JSON.parse(
        execFileSync('docker', ['inspect', id], { encoding: 'utf8' }),
      )[0].Config.Env;
      assert.ok(
        environment.includes(`POSTGRES_PASSWORD=${secret}`),
        'Prepared credentials must survive Compose interpolation exactly',
      );
      const up = spawnSync(
        'docker',
        [
          'compose',
          '-f',
          preparedFile,
          '--profile',
          'runtime',
          'up',
          '-d',
          '--wait',
          '--wait-timeout',
          '30',
          '--no-deps',
          '--no-build',
          '--pull',
          'never',
          'postgres',
        ],
        { encoding: 'utf8', timeout: 35_000 },
      );
      assert.equal(up.status, 0, 'Start only the uniquely named disposable PostgreSQL fixture');
      for (const service of ['postgres-init', 'postgres-relayer-init']) {
        const bootstrap = spawnSync(
          'docker',
          [
            'compose',
            '-f',
            preparedFile,
            '--profile',
            'runtime',
            '--profile',
            'signer',
            'run',
            '--rm',
            '--no-deps',
            '--pull',
            'never',
            service,
          ],
          { encoding: 'utf8', timeout: 30_000 },
        );
        assert.equal(
          bootstrap.status,
          0,
          `Checked-in ${service} bootstrap must remain executable: ${bootstrap.stderr}`,
        );
      }
      const actualDatabases = execFileSync(
        'docker',
        [
          'exec',
          id,
          'psql',
          '-U',
          model.services.postgres.environment.POSTGRES_USER,
          '-d',
          model.services.postgres.environment.POSTGRES_DB,
          '-Atc',
          'SELECT datname FROM pg_database',
        ],
        { encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      for (const expected of Object.values(c.databases))
        assert.ok(actualDatabases.includes(expected), `Isolated bootstrap omitted ${expected}`);
      assert.throws(
        () =>
          materializeContractCohort(cohort, {
            checkout,
            envFile,
            outputDirectory: path.join(temporary, 'bad-abi'),
            abiBytes: Buffer.from('[]'),
          }),
        /ABI digest/,
      );
      const changed = readFileSync(envFile, 'utf8').replace(
        'GATEWAY_NEW_TRADE_INTAKE_PAUSED="true"',
        'GATEWAY_NEW_TRADE_INTAKE_PAUSED="false"',
      );
      writeFileSync(envFile, changed);
      assert.throws(
        () =>
          materializeContractCohort(cohort, {
            checkout,
            envFile,
            outputDirectory: path.join(temporary, 'bad-profile'),
            abiBytes,
          }),
        /approved incident configuration/,
      );
    } finally {
      if (containerAttempted && preparedFile) {
        const cleanup = spawnSync(
          'docker',
          [
            'compose',
            '-f',
            preparedFile,
            '--profile',
            'runtime',
            'down',
            '--volumes',
            '--remove-orphans',
          ],
          { encoding: 'utf8', timeout: 15_000 },
        );
        assert.equal(cleanup.status, 0, 'Remove only the uniquely named fixture project');
      }
      if (added) git(['worktree', 'remove', checkout]);
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);
