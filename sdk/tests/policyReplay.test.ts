import {
  evaluatePolicy,
  evaluatePolicyInput,
  evaluatePolicyRecord,
  reproducesPolicyDecision,
  type PolicyEvaluationInput,
  type RecordedPolicyInput,
  type PolicyBundle,
} from '../src/policy/policyEngine';
import { recordPolicyInput } from '../src/policy/policyInput';
import { SETTLEMENT_POLICY_BUNDLE_V1 } from '../src/policy/settlementPolicyV1';
import { SETTLEMENT_POLICY_COMMANDS } from '../src/policy/settlementPolicyCodes';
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

it('evaluates and records the same captured facts even when a Proxy changes later inspections', () => {
  const target = {
    tradeId: '1',
    triggerType: 'RELEASE_STAGE_1',
    trade: { status: 0, arrivalRecorded: false },
    tradePaused: false,
    containment: { state: 'clear' },
  };
  let inspections = 0;
  const facts = new Proxy(target, {
    ownKeys(value) {
      inspections += 1;
      return Reflect.ownKeys(value).filter((key) => inspections === 1 || key !== 'tradePaused');
    },
  });
  const record = evaluatePolicyRecord(
    SETTLEMENT_POLICY_BUNDLE_V1,
    SETTLEMENT_POLICY_COMMANDS.oracleTrigger,
    { kind: 'facts', facts },
  );
  expect(record.decision.outcome).toBe('allow');
  expect(inspections).toBe(1);
  expect(record.input).toEqual({ kind: 'facts', facts: target });
  expect(
    reproducesPolicyDecision(SETTLEMENT_POLICY_BUNDLE_V1, record.decision, roundTrip(record.input)),
  ).toBe(true);
});

it.each(['toString', 'constructor', '__proto__'])(
  'requires an own fact named %s rather than accepting an inherited descriptor',
  (name) => {
    const evaluate = jest.fn(() => true);
    const isolated: PolicyBundle = {
      ...bundle,
      commands: {
        'own.command': {
          command: 'own.command',
          requiredFacts: [name],
          rules: [
            { id: 'probe', reasonCode: 'DENY', description: 'Probe required facts.', evaluate },
          ],
        },
      },
    };
    const record = evaluatePolicyRecord(isolated, 'own.command', { kind: 'facts', facts: {} });
    expect(record.decision).toMatchObject({ outcome: 'deny', reasonCodes: ['POL_INPUT_MISSING'] });
    expect(evaluate).not.toHaveBeenCalled();
    expect(reproducesPolicyDecision(isolated, record.decision, roundTrip(record.input))).toBe(true);

    const present = evaluatePolicyRecord(isolated, 'own.command', {
      kind: 'facts',
      facts: { [name]: true },
    });
    expect(present.decision.outcome).toBe('allow');
    expect(reproducesPolicyDecision(isolated, present.decision, roundTrip(present.input))).toBe(
      true,
    );
  },
);
