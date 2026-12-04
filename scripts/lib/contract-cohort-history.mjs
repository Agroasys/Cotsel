import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { assertSupportedCohortContract } from './contract-cohort-protocol.mjs';
const require = createRequire(import.meta.url);
const { assertMigrationHistory } = require('../../shared-db/migrate.js');
const {
  loadIndexerHistory,
  loadIndexerMigrationManifest,
  validateIndexerHistory,
} = require('../../indexer/migrate.js');

export function assertCohortCheckout(cohort, checkout) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' });
  assert.equal(head.status, 0, 'Candidate checkout is unavailable');
  assert.equal(
    head.stdout.trim(),
    cohort.manifest.source.commit,
    'Candidate checkout differs from recorded source',
  );
  const diff = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: checkout,
    encoding: 'utf8',
  });
  assert.equal(diff.status, 0, 'Candidate checkout cannot be inspected');
  assert.equal(diff.stdout.trim(), '', 'Candidate checkout has uncommitted source changes');
  assertSupportedCohortContract(
    readFileSync(path.join(checkout, 'contracts/src/AgroasysEscrow.sol'), 'utf8'),
  );
}

export async function assertContractCohortHistories(cohort, checkout, pools) {
  assertCohortCheckout(cohort, checkout);
  for (const component of Object.keys(cohort.configuration.databases)) {
    const pool = pools[component];
    assert.ok(pool, `${component} migration observation connection is required`);
    const result = await pool.query('SELECT current_database() AS database');
    assert.equal(
      result.rows[0].database,
      cohort.configuration.databases[component],
      `${component} history belongs to another cohort database`,
    );
    if (component === 'indexer') {
      const migrations = loadIndexerMigrationManifest(
        path.join(checkout, 'indexer/db/migrations.json'),
      );
      validateIndexerHistory(migrations, await loadIndexerHistory(pool), { requireAll: true });
    } else {
      await assertMigrationHistory({
        pool,
        serviceName: component,
        manifestPath: path.join(checkout, component, 'src/database/migrations.json'),
      });
    }
  }
}
