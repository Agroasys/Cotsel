// A Postgres suite that skips when its database variable is missing passes silently
// if a workflow edit drops that variable. This test fails instead: every Postgres suite
// gated on the environment must have at least one alternative of its gate satisfied by
// the env of the release gate job that runs its workspace.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const workflow = fs.readFileSync(new URL('.github/workflows/release-gate.yml', root), 'utf8');

/** `const name = <condition> ? describe : describe.skip`, on one line or several. */
const GATE = /const\s+\w+\s*=\s*([^;]*?)\s*\?\s*describe\s*:\s*describe\.skip/gu;
/** One `||` alternative: `process.env.NAME`, `Boolean(process.env.NAME)` or `=== 'true'`. */
const ALTERNATIVE =
  /^(?:Boolean\(\s*process\.env\.([A-Z][A-Z0-9_]*)\s*\)|process\.env\.([A-Z][A-Z0-9_]*)(\s*===\s*'true')?)$/u;
const POSTGRES_SUITE = /\.postgres\.test\.ts$|\.integration\.js$/u;
/**
 * Known gaps, each with an issue, keyed by suite path. Remove an entry when the suite
 * runs in CI; the test fails if an entry no longer names a gated suite.
 */
const NOT_YET_IN_CI = new Map([]);

/** Parses a gate condition into the variables that enable it, or null if unrecognized. */
function parseGate(condition) {
  const alternatives = [];
  for (const part of condition.split('||').map((text) => text.trim())) {
    const match = ALTERNATIVE.exec(part);
    if (!match) return null;
    alternatives.push({ name: match[1] ?? match[2], requiresTrue: Boolean(match[3]) });
  }
  return alternatives;
}

/** The job-level `env:` of a release gate job, as name → unquoted value. */
function jobEnv(text, job) {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  if (start === -1) return null;
  const env = new Map();
  let inEnv = false;
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line)) break;
    if (/^ {4}\S/u.test(line)) {
      inEnv = line === '    env:';
      continue;
    }
    const entry = inEnv && /^ {6}([A-Z][A-Z0-9_]*):\s*(.*)$/u.exec(line);
    if (entry) env.set(entry[1], entry[2].replace(/^(['"])(.*)\1$/u, '$2'));
  }
  return env;
}

function satisfied(alternatives, env) {
  return alternatives.some(({ name, requiresTrue }) =>
    requiresTrue ? env.get(name) === 'true' : Boolean(env.get(name)),
  );
}

/** Every environment-gated Postgres suite, with its workspace and parsed gate. */
function gatedSuites() {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((path) => POSTGRES_SUITE.test(path));
  const suites = [];
  for (const path of files) {
    for (const match of fs.readFileSync(new URL(path, root), 'utf8').matchAll(GATE)) {
      if (!match[1].includes('process.env.')) continue;
      suites.push({ path, workspace: path.split('/')[0], alternatives: parseGate(match[1]) });
    }
  }
  return suites;
}

test('every environment gate of a Postgres suite is in a recognized form', () => {
  const unrecognized = gatedSuites()
    .filter(({ alternatives }) => alternatives === null)
    .map(({ path }) => path);
  assert.deepEqual(unrecognized, []);
});

test('every gated Postgres suite is enabled by the env of its release gate job', () => {
  const suites = gatedSuites().filter(({ alternatives }) => alternatives !== null);
  assert.ok(suites.length > 0, 'expected at least one gated Postgres suite');
  const missing = suites
    .filter(({ path }) => !NOT_YET_IN_CI.has(path))
    .filter(({ workspace, alternatives }) => {
      const env = jobEnv(workflow, workspace);
      return env === null || !satisfied(alternatives, env);
    })
    .map(({ path, workspace, alternatives }) => {
      const names = alternatives.map(({ name }) => name).join(' || ');
      return `${path}: job ${workspace} sets none of ${names}`;
    });
  assert.deepEqual(missing, []);
});

test('the gateway user-action suites run on the gateway job database URL', () => {
  const env = jobEnv(workflow, 'gateway');
  assert.ok(env?.get('SETTLEMENT_ACTIVITY_DATABASE_URL'), 'gateway job sets the database URL');
  const userAction = gatedSuites().filter(({ path }) =>
    /^gateway\/tests\/(?:userAction\w+|pairedLifecycleBridge)\.postgres\.test\.ts$/u.test(path),
  );
  assert.equal(userAction.length, 10);
  for (const { path, alternatives } of userAction) {
    assert.ok(
      alternatives?.some(({ name }) => name === 'SETTLEMENT_ACTIVITY_DATABASE_URL'),
      `${path} gates on SETTLEMENT_ACTIVITY_DATABASE_URL`,
    );
  }
});

test('gate parsing covers the single-line, multi-line and local-only forms', () => {
  const [ci, local] = [
    `const describePostgres =\n  process.env.GATEWAY_TEST_USE_LOCAL_POSTGRES === 'true' ||\n  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL)\n    ? describe\n    : describe.skip;`,
    `const describeLocal =\n  process.env.GATEWAY_TEST_USE_LOCAL_POSTGRES === 'true' ? describe : describe.skip;`,
  ].map((source) => parseGate([...source.matchAll(GATE)][0][1]));
  const env = new Map([['SETTLEMENT_ACTIVITY_DATABASE_URL', 'postgresql://ci']]);
  assert.equal(ci.length, 2);
  assert.ok(satisfied(ci, env));
  assert.ok(!satisfied(local, env), 'a local-only gate is not enabled by the CI URL');
  assert.ok(!satisfied(ci, new Map([['SETTLEMENT_ACTIVITY_DATABSE_URL', 'x']])));
  assert.equal(parseGate('process.env.X && other'), null);
});

test('each known gap still names a gated suite, so a fixed gap cannot stay listed', () => {
  const paths = new Set(gatedSuites().map(({ path }) => path));
  for (const path of NOT_YET_IN_CI.keys()) {
    assert.ok(paths.has(path), `${path} no longer gates a suite; remove it from NOT_YET_IN_CI`);
  }
});
