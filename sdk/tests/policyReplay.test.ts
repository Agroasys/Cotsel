import {
  evaluatePolicy,
  evaluatePolicyInput,
  evaluatePolicyRecord,
  reproducesPolicyDecision,
  type PolicyEvaluationInput,
  type RecordedPolicyInput,
} from '../src/policy/policyEngine';
import { recordPolicyInput } from '../src/policy/policyInput';
import { allowed, bundle, definition } from './fixtures/policyTestBundle';

const roundTrip = (value: RecordedPolicyInput): RecordedPolicyInput =>
  JSON.parse(JSON.stringify(value)) as RecordedPolicyInput;

it('replays a rejected input after its recorded envelope survives JSON storage', () => {
  const facts = { ...allowed, extra: new Date('2026-01-01') };
  const stored = evaluatePolicy(bundle, 'test.command', facts);
  const recorded = recordPolicyInput({ kind: 'facts', facts }, definition.requiredFacts).recorded;
  expect(reproducesPolicyDecision(bundle, stored, roundTrip(recorded))).toBe(true);
});

it.each([
  ['invalid facts', { kind: 'facts', facts: { ...allowed, extra: new Date('2026-01-01') } }],
  ['non-object facts', { kind: 'facts', facts: null }],
  ['malformed envelope', { kind: 'other' }],
  [
    'missing facts with invalid data',
    { kind: 'facts', facts: { amount: 5, extra: new Date('2026-01-01') } },
  ],
])('captures an exactly replayable denial for %s', (_name, raw) => {
  const { decision, input } = evaluatePolicyRecord(
    bundle,
    'test.command',
    raw as PolicyEvaluationInput,
  );
  expect(decision.outcome).toBe('deny');
  expect(input.kind).toBe('rejected');
  expect(reproducesPolicyDecision(bundle, decision, roundTrip(input))).toBe(true);
});

it('retains ordinary loaded-fact and unavailable decision digests', () => {
  for (const raw of [
    { kind: 'facts', facts: allowed },
    { kind: 'unavailable', detail: 'owner read failed' },
  ] as PolicyEvaluationInput[]) {
    const record = evaluatePolicyRecord(bundle, 'test.command', raw);
    expect(record.decision).toEqual(evaluatePolicyInput(bundle, 'test.command', raw));
    expect(reproducesPolicyDecision(bundle, record.decision, roundTrip(record.input))).toBe(true);
  }
});

it('never runs rules or grants live authority from a recorded rejection', () => {
  const evaluate = jest.fn(() => true);
  const isolated = {
    ...bundle,
    commands: {
      'test.command': {
        ...definition,
        rules: [
          {
            ...definition.rules[0],
            id: 'probe',
            reasonCode: 'DENY',
            description: 'probe',
            evaluate,
          },
        ],
      },
    },
  };
  const record = evaluatePolicyRecord(isolated, 'test.command', {
    kind: 'facts',
    facts: { ...allowed, extra: new Date() },
  });
  expect(reproducesPolicyDecision(isolated, record.decision, roundTrip(record.input))).toBe(true);
  expect(
    evaluatePolicyInput(isolated, 'test.command', record.input as PolicyEvaluationInput).outcome,
  ).toBe('deny');
  expect(evaluate).not.toHaveBeenCalled();
});

it('rejects tampered rejection metadata, including missing-fact names', () => {
  const record = evaluatePolicyRecord(bundle, 'test.command', {
    kind: 'facts',
    facts: { amount: 5, extra: new Date() },
  });
  for (const delta of [
    { problem: 'changed' },
    { status: 'ok' },
    { missing: ['amount'] },
    { missing: ['unknown'] },
    { extra: 'unbound' },
  ]) {
    expect(
      reproducesPolicyDecision(bundle, record.decision, {
        ...roundTrip(record.input),
        ...delta,
      } as RecordedPolicyInput),
    ).toBe(false);
  }
});

it('rejects accessor metadata without invoking the getter', () => {
  const record = evaluatePolicyRecord(bundle, 'test.command', {
    kind: 'other',
  } as unknown as PolicyEvaluationInput);
  const getter = jest.fn(() => {
    throw new Error('must not run');
  });
  const malicious = Object.defineProperty({ ...record.input }, 'problem', {
    enumerable: true,
    get: getter,
  });
  expect(reproducesPolicyDecision(bundle, record.decision, malicious)).toBe(false);
  expect(getter).not.toHaveBeenCalled();
  expect(
    reproducesPolicyDecision(bundle, record.decision, {
      kind: 'rejected',
      status: 'invalid',
      problem: 1,
    } as unknown as RecordedPolicyInput),
  ).toBe(false);
});
