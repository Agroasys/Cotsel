// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chainSuites, incompleteSuites } from '../assert-chain-suites-ran.mjs';
import { evaluateFindings, REVIEWED_FINDINGS } from '../contract-static-analysis-gate.mjs';
import { RELEASE_GATE_CHECKS } from '../evaluate-release-gate.mjs';

const workflow = readFileSync(
  new URL('../../.github/workflows/release-gate.yml', import.meta.url),
  'utf8',
);
const job = (name) => {
  const text = workflow.slice(workflow.indexOf(`\n  ${name}:\n`) + 1);
  return text.slice(0, text.search(/\n {2}[a-z][a-z-]*:\n/u));
};

test('the payment suites are on in the job of each service, and a skipped one fails it', () => {
  assert.equal(chainSuites('gateway').length, 10);
  assert.equal(chainSuites('oracle').length, 4);
  assert.equal(chainSuites('treasury').length, 6);
  for (const [name, variable] of [
    ['gateway', 'RUN_GATEWAY_ORDER_CHAIN'],
    ['oracle', 'RUN_ORACLE_ORDER_CHAIN'],
    ['treasury', 'RUN_TREASURY_ORDER_CHAIN'],
  ]) {
    assert.match(job(name), new RegExp(`\\n {6}${variable}: 'true'\\n`, 'u'));
    assert.match(job(name), /uses: \.\/\.github\/actions\/order-chain\n/u);
    assert.match(job(name), new RegExp(`assert-chain-suites-ran\\.mjs .*${name}-jest\\.json`, 'u'));
  }
});

test('a change to what the payment suites run also selects them', () => {
  const none = Object.fromEntries(
    [
      'full_matrix',
      'shared',
      'contracts',
      'sdk',
      'oracle',
      'gateway',
      'notifications',
      'treasury',
    ].map((name) => [name, false]),
  );
  for (const [name, inputs] of [
    ['gateway', ['gateway', 'contracts', 'sdk', 'oracle', 'notifications']],
    ['oracle', ['oracle', 'contracts', 'sdk', 'notifications']],
    ['treasury', ['treasury', 'contracts', 'sdk', 'oracle']],
  ]) {
    const { required } = RELEASE_GATE_CHECKS.find((check) => check.job === name);
    assert.equal(required(none), false);
    const condition = job(name)
      .split('\n')
      .find((line) => line.startsWith('    if:'));
    for (const input of inputs) {
      assert.equal(required({ ...none, [input]: true }), true, `${name} ${input}`);
      assert.ok(condition.includes(`needs.changes.outputs.${input} == 'true'`), `${name} ${input}`);
    }
  }
});

test('a suite that is missing, skipped, empty or failed is incomplete', () => {
  const suite = 'gateway/tests/a.test.ts';
  const ran = (status, ...statuses) => ({
    testResults: [
      {
        name: `/x/${suite}`,
        status,
        assertionResults: statuses.map((value) => ({ status: value })),
      },
    ],
  });
  assert.deepEqual(incompleteSuites([suite], ran('passed', 'passed', 'passed')), []);
  for (const report of [
    { testResults: [] },
    ran('passed'),
    ran('passed', 'passed', 'pending'),
    ran('failed', 'passed', 'failed'),
    ran('failed', 'passed'),
  ])
    assert.equal(incompleteSuites([suite], report).length, 1);
  assert.equal(incompleteSuites([], ran('passed', 'passed')).length, 1);
});

const [id, decision] = [...REVIEWED_FINDINGS][0];
const today = new Date('2027-01-02T00:00:00Z');
const approved = {
  ...decision,
  independentReview: { reviewer: 'independent-reviewer', reviewedOn: '2027-01-01' },
};
const finding = {
  id,
  impact: 'High',
  check: decision.check,
  elements: [
    {
      type: 'function',
      name: decision.function,
      source_mapping: { filename_relative: decision.file },
    },
  ],
};
const evaluate = (detectors, change = {}, options = {}) =>
  evaluateFindings(
    { success: true, results: { detectors } },
    { reviewed: new Map([[id, { ...approved, ...change }]]), today, ...options },
  );

test('only the exact finding with an independent review passes', () => {
  assert.deepEqual(evaluate([finding]), []);
  assert.deepEqual(evaluate([finding, { ...finding, id: 'low', impact: 'Low' }]), []);
  for (const review of [
    null,
    { reviewer: decision.owner, reviewedOn: '2027-01-01' },
    { reviewer: `${decision.owner.toLowerCase()} `, reviewedOn: '2027-01-01' },
    { reviewer: 'independent-reviewer' },
    { reviewer: 'independent-reviewer', reviewedOn: '2099-99-99' },
    { reviewer: 'independent-reviewer', reviewedOn: '2027-01-03' },
    { reviewer: 'independent-reviewer', reviewedOn: '2020-01-01' },
  ])
    assert.match(evaluate([finding], { independentReview: review }).join(), /independent review/u);
});

test('any other high finding fails, also of the same kind', () => {
  assert.match(evaluate([finding, { ...finding, id: 'other' }]).join(), /no reviewed decision/u);
  assert.match(evaluate([{ ...finding, check: 'reentrancy-eth' }]).join(), /not the finding/u);
  assert.match(evaluate([finding, finding]).join(), /twice/u);
});

test('a decision ends with its date, its sources, its document or its finding', () => {
  assert.match(evaluate([finding], { expiresOn: '2027-01-01' }).join(), /expired/u);
  assert.match(evaluate([finding], { expiresOn: 'soon' }).join(), /expired/u);
  assert.match(evaluate([finding], { expiresOn: '2027-12-01' }).join(), /more than 90 days/u);
  assert.match(evaluate([finding], {}, { hash: () => 'changed' }).join(), /changed after/u);
  assert.match(evaluate([finding], {}, { exists: () => false }).join(), /no document/u);
  assert.match(evaluate([]).join(), /not reported any more/u);
});

test('a failed or missing analysis never passes', () => {
  for (const report of [
    null,
    {},
    { success: false, results: { detectors: [] } },
    { success: true },
  ])
    assert.equal(evaluateFindings(report).length, 1);
  // Also reports what a source comment or a triage file would hide.
  assert.match(
    job('contracts'),
    /--fail-none --show-ignored-findings --json .* && node .*static-analysis-gate\.mjs/u,
  );
});
