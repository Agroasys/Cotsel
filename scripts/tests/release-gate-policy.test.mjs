import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { RELEASE_GATE_CHECKS, evaluateReleaseGateNeeds } from '../evaluate-release-gate.mjs';

test('the required aggregate includes the reusable security workflow and retained scanner evidence', () => {
  const workflow = fs.readFileSync(
    new URL('../../.github/workflows/release-gate.yml', import.meta.url),
    'utf8',
  );
  const security = fs.readFileSync(
    new URL('../../.github/workflows/repository-security.yml', import.meta.url),
    'utf8',
  );
  assert.match(
    workflow,
    /repository-security:\n\s+uses: \.\/\.github\/workflows\/repository-security.yml/u,
  );
  assert.match(workflow.slice(workflow.indexOf('  release-gate:')), /- repository-security/u);
  assert.match(security, /node scripts\/security-scan-evidence.mjs/u);
  assert.match(security, /node scripts\/security-scanner-selftest.mjs/u);
  assert.match(security, /if-no-files-found: error/u);
  assert.match(security, /scan-ref: infra\/terraform/u);
});

const selectionNames = [
  'auth',
  'contracts',
  'full_matrix',
  'gateway',
  'indexer',
  'notifications',
  'oracle',
  'reconciliation',
  'ricardian',
  'sdk',
  'shared',
  'treasury',
];

function makeNeeds({ selected = [], status = 'success' } = {}) {
  const outputs = Object.fromEntries(
    selectionNames.map((name) => [name, selected.includes(name) ? 'true' : 'false']),
  );
  const needs = { changes: { outputs, result: status } };
  for (const { job } of RELEASE_GATE_CHECKS) {
    needs[job] ??= { result: status };
  }
  return needs;
}

function setOptionalJobs(needs, status) {
  for (const check of RELEASE_GATE_CHECKS) {
    if (!check.required(Object.fromEntries(selectionNames.map((name) => [name, false])))) {
      needs[check.job].result = status;
    }
  }
}

test('accepts a complete full-matrix release gate', () => {
  const result = evaluateReleaseGateNeeds(makeNeeds({ selected: ['full_matrix'] }));
  assert.equal(result.passed, true);
});

test('rejects every failed critical check', () => {
  for (const { job, label } of RELEASE_GATE_CHECKS) {
    const needs = makeNeeds({ selected: ['full_matrix'] });
    needs[job].result = 'failure';
    const result = evaluateReleaseGateNeeds(needs);
    assert.equal(result.passed, false, `${label} failure must block the gate`);
  }
});

test('rejects every skipped full-matrix check', () => {
  for (const { job, label } of RELEASE_GATE_CHECKS) {
    const needs = makeNeeds({ selected: ['full_matrix'] });
    needs[job].result = 'skipped';
    const result = evaluateReleaseGateNeeds(needs);
    assert.equal(result.passed, false, `${label} skip must block the full matrix`);
  }
});

test('rejects every cancelled critical check', () => {
  for (const { job, label } of RELEASE_GATE_CHECKS) {
    const needs = makeNeeds({ selected: ['full_matrix'] });
    needs[job].result = 'cancelled';
    const result = evaluateReleaseGateNeeds(needs);
    assert.equal(result.passed, false, `${label} cancellation must block the gate`);
  }
});

test('accepts legitimate path-filter skips', () => {
  const needs = makeNeeds({ selected: ['gateway'] });
  setOptionalJobs(needs, 'skipped');
  needs.gateway.result = 'success';
  const result = evaluateReleaseGateNeeds(needs);
  assert.equal(result.passed, true);
});

test('rejects a selected path that is skipped', () => {
  const needs = makeNeeds({ selected: ['gateway'] });
  setOptionalJobs(needs, 'skipped');
  needs.gateway.result = 'skipped';
  const result = evaluateReleaseGateNeeds(needs);
  assert.equal(result.passed, false);
  assert.match(result.failures[0].reason, /ci\/gateway was required but finished with skipped/);
});

test('shared changes require every path-filtered check', () => {
  const needs = makeNeeds({ selected: ['shared'] });
  needs.treasury.result = 'skipped';
  const result = evaluateReleaseGateNeeds(needs);
  assert.equal(result.passed, false);
  assert.match(result.failures[0].reason, /ci\/treasury was required but finished with skipped/);
});

test('rejects missing path-selection output', () => {
  const needs = makeNeeds();
  delete needs.changes.outputs.gateway;
  assert.throws(
    () => evaluateReleaseGateNeeds(needs),
    /changes\.outputs\.gateway must be "true" or "false"/,
  );
});

test('rejects an unknown job result', () => {
  const needs = makeNeeds();
  needs['runtime-gate'] = { result: 'neutral' };
  const result = evaluateReleaseGateNeeds(needs);
  assert.equal(result.passed, false);
  assert.match(result.failures[0].reason, /invalid or missing result/);
});

test('rejects every release-gate dependency that is not evaluated', () => {
  const needs = makeNeeds();
  needs['new-required-job'] = { result: 'failure' };
  assert.throws(
    () => evaluateReleaseGateNeeds(needs),
    /release gate needs contains unevaluated jobs: new-required-job/,
  );
});

test('command writes the release-gate report', () => {
  const reportPath = path.join(os.tmpdir(), `cotsel-release-gate-${process.pid}.txt`);
  const scriptPath = fileURLToPath(new URL('../evaluate-release-gate.mjs', import.meta.url));
  try {
    const result = spawnSync(process.execPath, [scriptPath, '--report', reportPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_GATE_NEEDS_JSON: JSON.stringify(makeNeeds({ selected: ['full_matrix'] })),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(reportPath, 'utf8'), /ci\/treasury => success \(required\)/);
  } finally {
    fs.rmSync(reportPath, { force: true });
  }
});

test('command preserves a report when the needs payload is invalid', () => {
  const reportPath = path.join(os.tmpdir(), `cotsel-release-gate-invalid-${process.pid}.txt`);
  const scriptPath = fileURLToPath(new URL('../evaluate-release-gate.mjs', import.meta.url));
  try {
    const result = spawnSync(process.execPath, [scriptPath, '--report', reportPath], {
      encoding: 'utf8',
      env: { ...process.env, RELEASE_GATE_NEEDS_JSON: '{}' },
    });
    assert.equal(result.status, 1);
    assert.match(
      fs.readFileSync(reportPath, 'utf8'),
      /changes\.outputs\.full_matrix must be "true" or "false"/,
    );
  } finally {
    fs.rmSync(reportPath, { force: true });
  }
});

test('workflow delegates exactly every required job result to the policy evaluator', () => {
  const workflowPath = fileURLToPath(
    new URL('../../.github/workflows/release-gate.yml', import.meta.url),
  );
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  const releaseGate = workflow.slice(workflow.indexOf('  release-gate:'));
  const needsBlock = releaseGate.slice(
    releaseGate.indexOf('    needs:'),
    releaseGate.indexOf('    steps:'),
  );
  const wiredJobs = needsBlock
    .split('\n')
    .filter((line) => line.startsWith('      - '))
    .map((line) => line.slice('      - '.length))
    .sort();
  const evaluatedJobs = RELEASE_GATE_CHECKS.map(({ job }) => job).sort();

  assert.match(releaseGate, /if: always\(\)/);
  assert.match(releaseGate, /RELEASE_GATE_NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
  assert.match(
    releaseGate,
    /run: node scripts\/evaluate-release-gate\.mjs --report ci-reports\/release-gate\.txt/,
  );
  assert.deepEqual(
    wiredJobs,
    evaluatedJobs,
    'release-gate.needs and RELEASE_GATE_CHECKS must contain the same jobs',
  );
});

test('shared package changes select every transitive consumer through the full shared matrix', () => {
  const workflowPath = fileURLToPath(
    new URL('../../.github/workflows/release-gate.yml', import.meta.url),
  );
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  const sharedFilter = workflow.slice(
    workflow.indexOf('            shared:'),
    workflow.indexOf('            contracts:'),
  );

  for (const workspace of [
    'shared-auth',
    'shared-db',
    'shared-edge',
    'shared-http',
    'shared-telemetry',
  ]) {
    assert.match(sharedFilter, new RegExp(`- '${workspace}/\\*\\*'`));
  }

  assert.match(sharedFilter, /- 'relayer\/\*\*'/);
  assert.match(workflow, /run_check relayer-tests pnpm --filter @agroasys\/relayer run test/);
  assert.match(workflow, /run_check relayer-build pnpm --filter @agroasys\/relayer run build/);

  const needs = makeNeeds({ selected: ['shared'] });
  for (const { job, label } of RELEASE_GATE_CHECKS) {
    if (job === 'changes') continue;
    needs[job].result = 'skipped';
    const result = evaluateReleaseGateNeeds(needs);
    assert.equal(result.passed, false, `${label} must run for a shared package change`);
    needs[job].result = 'success';
  }
});

test('stacked PRs run release and Terraform checks without widening publication', () => {
  const repairBases = [
    'repair/signer-request-lifetime-645-20261203',
    'repair/cohort-rollback-643-20261203',
  ];
  const branches = (workflow, event) => {
    const match = workflow.match(
      new RegExp(`^  ${event}:\\n(?: {4}#.*\\n)*    branches:\\n((?:      - [^\\n]+\\n)+)`, 'm'),
    );
    assert.ok(match, `${event} branch filter must exist`);
    return [...match[1].matchAll(/^ {6}- (.+)$/gm)].map((entry) =>
      entry[1].replace(/^['"]|['"]$/g, ''),
    );
  };
  for (const name of ['release-gate', 'release-images']) {
    const workflow = fs.readFileSync(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    );
    const triggers = workflow.slice(workflow.indexOf('on:'), workflow.indexOf('permissions:'));
    assert.deepEqual(branches(triggers, 'pull_request'), [
      'main',
      'integration/**',
      'design/**',
      'remediation/**',
      ...repairBases,
    ]);
    assert.deepEqual(branches(triggers, 'push'), ['main']);
    assert.doesNotMatch(triggers, /pull_request_target|branches:\n {6}- ['"]?\*|workflow_run/u);
  }
  const terraform = fs.readFileSync(
    new URL('../../.github/workflows/terraform.yml', import.meta.url),
    'utf8',
  );
  const terraformTriggers = terraform.slice(
    terraform.indexOf('on:'),
    terraform.indexOf('permissions:'),
  );
  assert.deepEqual(branches(terraformTriggers, 'pull_request'), ['main', ...repairBases]);
  assert.match(terraformTriggers, /paths:\n {6}- '\.github\/workflows\/terraform\.yml'/u);
  assert.doesNotMatch(terraformTriggers, /pull_request_target|workflow_run|^ {2}push:/mu);
  const images = fs.readFileSync(
    new URL('../../.github/workflows/release-images.yml', import.meta.url),
    'utf8',
  );
  assert.match(images, /if: github\.ref == 'refs\/heads\/main'/u);
  assert.match(images, /if \[ "\$GITHUB_REF" = "refs\/heads\/main" \]; then/u);
});

test('the Postgres suite CI-env guard runs on every change', () => {
  const workflow = fs.readFileSync(
    new URL('../../.github/workflows/release-gate.yml', import.meta.url),
    'utf8',
  );
  const docsProfileGuard = workflow.slice(
    workflow.indexOf('  docs-profile-guard:'),
    workflow.indexOf('  env-profile-regression:'),
  );
  assert.doesNotMatch(docsProfileGuard, /^ {4}if:/m);
  assert.match(
    docsProfileGuard,
    /^ +run_check postgres-suite-ci-env node --test scripts\/tests\/postgres-suite-ci-env\.test\.mjs$/mu,
  );
});
