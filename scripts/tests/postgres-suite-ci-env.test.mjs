// A Postgres suite that skips when its database variable is missing passes silently
// if a workflow edit drops that variable. This test fails instead: every variable that
// gates a Postgres suite must be set in the release gate workflow.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const workflow = fs.readFileSync(new URL('.github/workflows/release-gate.yml', root), 'utf8');

/** `process.env.NAME ? describe : describe.skip` and the `=== 'true'` form. */
const GATE = /process\.env\.([A-Z][A-Z0-9_]*)(?: === 'true')? \? describe : describe\.skip/gu;
const POSTGRES_SUITE = /\.postgres\.test\.ts$|\.integration\.js$/u;
/**
 * Known gaps, each with an issue. Remove an entry when its suites run in CI; the test
 * fails if an entry no longer gates any suite.
 */
const NOT_YET_IN_CI = new Map([
  // Local-only user-action suites (Docker or a local superuser). Tracked in #1028.
  ['GATEWAY_TEST_USE_LOCAL_POSTGRES', '#1028'],
]);

function gatingVariables() {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((path) => POSTGRES_SUITE.test(path));
  const variables = new Map();
  for (const path of files) {
    for (const match of fs.readFileSync(new URL(path, root), 'utf8').matchAll(GATE)) {
      variables.set(match[1], [...(variables.get(match[1]) ?? []), path]);
    }
  }
  return variables;
}

test('every variable that gates a Postgres suite is set in the release gate', () => {
  const variables = gatingVariables();
  assert.ok(variables.size > 0, 'expected at least one gated Postgres suite');
  const missing = [...variables]
    .filter(([name]) => !NOT_YET_IN_CI.has(name))
    .filter(([name]) => !new RegExp(`^\\s+${name}:`, 'mu').test(workflow))
    .map(([name, paths]) => `${name} (${paths.join(', ')})`);
  assert.deepEqual(missing, []);
});

test('each known gap still gates a suite, so a fixed gap cannot stay listed', () => {
  const variables = gatingVariables();
  for (const name of NOT_YET_IN_CI.keys()) {
    assert.ok(variables.has(name), `${name} no longer gates a suite; remove it from NOT_YET_IN_CI`);
  }
});
