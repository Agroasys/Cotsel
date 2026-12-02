import {
  POLICY_DECISION_SCHEMA_VERSION,
  evaluatePolicy,
  evaluatePolicyInput,
  policyBundleHash,
  policyBundleProblems,
  policyDecisionForUnavailableInput,
  policyInputDigest,
  reproducesPolicyDecision,
  type PolicyBundle,
} from '../src/policy/policyEngine';
import { allowed, bundle, definition, type Facts } from './fixtures/policyTestBundle';

describe('policy engine', () => {
  it('allows when every rule passes and records the bundle and input identity', () => {
    const decision = evaluatePolicy(bundle, 'test.command', allowed);
    expect(decision).toEqual({
      schemaVersion: POLICY_DECISION_SCHEMA_VERSION,
      bundleId: 'test.bundle',
      bundleVersion: 1,
      bundleHash: policyBundleHash(bundle),
      command: 'test.command',
      outcome: 'allow',
      reasonCodes: [],
      failedRules: [],
      skippedRules: [],
      inputDigest: policyInputDigest(bundle, 'test.command', { kind: 'facts', facts: allowed }),
    });
    expect(decision.inputDigest).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('reports every failed rule in rule order and skips dependents of failed rules', () => {
    const decision = evaluatePolicy(bundle, 'test.command', { amount: 11, limit: 10, owner: null });
    expect(decision.outcome).toBe('deny');
    expect(decision.reasonCodes).toEqual(['POL_OWNER_REQUIRED', 'POL_LIMIT_EXCEEDED']);
    expect(decision.failedRules).toEqual(['owner_present', 'within_limit']);
    expect(decision.skippedRules).toEqual(['owner_is_alice']);
  });

  it('denies an unknown command', () => {
    const decision = evaluatePolicy(bundle, 'other.command', allowed);
    expect(decision).toMatchObject({ outcome: 'deny', reasonCodes: ['POL_COMMAND_UNKNOWN'] });
    expect(evaluatePolicy(bundle, 'toString', allowed).reasonCodes).toEqual([
      'POL_COMMAND_UNKNOWN',
    ]);
  });

  it('denies when a required fact is missing, but accepts an explicit null', () => {
    const missing = evaluatePolicy(bundle, 'test.command', { amount: 1, owner: 'alice' } as Facts);
    expect(missing).toMatchObject({
      outcome: 'deny',
      reasonCodes: ['POL_INPUT_MISSING'],
      detail: 'Missing facts: limit',
    });
    expect(evaluatePolicy(bundle, 'test.command', null as unknown as Facts).reasonCodes).toEqual([
      'POL_INPUT_MISSING',
    ]);
    expect(evaluatePolicy(bundle, 'test.command', { ...allowed, owner: null }).reasonCodes).toEqual(
      ['POL_OWNER_REQUIRED'],
    );
  });

  it('denies when a rule throws or returns a non-boolean', () => {
    const throwing: PolicyBundle = {
      ...bundle,
      commands: {
        'test.command': {
          ...definition,
          rules: [
            definition.rules[0],
            {
              id: 'explodes',
              reasonCode: 'POL_NEVER',
              description: 'Throws.',
              evaluate: () => {
                throw new Error('boom');
              },
            },
          ],
        },
      },
    };
    expect(evaluatePolicy(throwing, 'test.command', allowed)).toMatchObject({
      outcome: 'deny',
      reasonCodes: ['POL_RULE_ERROR'],
      failedRules: ['explodes'],
      detail: 'Rule explodes failed: boom',
    });

    const nonBoolean: PolicyBundle = {
      ...bundle,
      commands: {
        'test.command': {
          ...definition,
          rules: [
            {
              id: 'truthy',
              reasonCode: 'POL_NEVER',
              description: 'Returns a string.',
              evaluate: () => 'yes' as unknown as boolean,
            },
          ],
        },
      },
    };
    expect(evaluatePolicy(nonBoolean, 'test.command', allowed).reasonCodes).toEqual([
      'POL_RULE_ERROR',
    ]);
  });

  it('gives rules frozen facts, so a rule cannot change what later rules see', () => {
    const mutating: PolicyBundle = {
      ...bundle,
      commands: {
        'test.command': {
          ...definition,
          rules: [
            {
              id: 'mutates',
              reasonCode: 'POL_NEVER',
              description: 'Tries to raise the limit.',
              evaluate: (f: Facts) => {
                (f as { limit: number }).limit = 1_000;
                return true;
              },
            },
            definition.rules[2],
          ],
        },
      },
    };
    const facts = { amount: 50, limit: 10, owner: 'alice' };
    expect(evaluatePolicy(mutating, 'test.command', facts).reasonCodes).toEqual(['POL_RULE_ERROR']);
    expect(facts.limit).toBe(10);
  });

  it('denies a command whose facts could not be loaded', () => {
    expect(
      policyDecisionForUnavailableInput(bundle, 'test.command', 'compliance store timed out'),
    ).toMatchObject({
      outcome: 'deny',
      reasonCodes: ['POL_INPUT_UNAVAILABLE'],
      detail: 'compliance store timed out',
    });
  });

  it('is deterministic: the input digest ignores key order and replay reproduces the decision', () => {
    const facts = { amount: 11, limit: 10, owner: 'bob' };
    const reordered = { owner: 'bob', limit: 10, amount: 11 };
    const stored = evaluatePolicy(bundle, 'test.command', facts);
    expect(evaluatePolicy(bundle, 'test.command', reordered)).toEqual(stored);
    const recorded = (f: object) => ({ kind: 'facts' as const, facts: f });
    expect(reproducesPolicyDecision(bundle, stored, recorded(reordered))).toBe(true);
    expect(reproducesPolicyDecision(bundle, stored, recorded({ ...facts, amount: 9 }))).toBe(false);
    expect(reproducesPolicyDecision({ ...bundle, version: 2 }, stored, recorded(facts))).toBe(
      false,
    );
  });

  it.each([
    ['read error', 'compliance store read failed: connection reset'],
    ['timeout', 'compliance store timed out after 2000 ms'],
    ['long detail', 'x'.repeat(500)],
  ])('replays a %s fact-load denial from its recorded input', (_label, detail) => {
    const stored = policyDecisionForUnavailableInput(bundle, 'test.command', detail);
    expect(stored).toMatchObject({
      outcome: 'deny',
      reasonCodes: ['POL_INPUT_UNAVAILABLE'],
      detail: detail.slice(0, 200),
    });
    const recorded = { kind: 'unavailable' as const, detail };
    expect(reproducesPolicyDecision(bundle, stored, recorded)).toBe(true);
    expect(evaluatePolicyInput(bundle, 'test.command', recorded)).toEqual(stored);
    // A changed detail, or claiming the facts did load, is not the recorded decision.
    expect(
      reproducesPolicyDecision(bundle, stored, {
        kind: 'unavailable',
        detail: `${detail}!`.slice(-200),
      }),
    ).toBe(false);
    expect(reproducesPolicyDecision(bundle, stored, { kind: 'facts', facts: allowed })).toBe(false);
  });

  it('never gives a load failure the same digest as a rejected input', () => {
    const unavailable = policyDecisionForUnavailableInput(
      bundle,
      'test.command',
      'facts is not an object',
    );
    const rejected = evaluatePolicy(bundle, 'test.command', [] as unknown as Facts);
    expect(rejected.reasonCodes).toEqual(['POL_INPUT_MISSING']);
    expect(rejected.inputDigest).not.toBe(unavailable.inputDigest);
    expect(
      evaluatePolicyInput(bundle, 'test.command', { kind: 'other' } as never).reasonCodes,
    ).toEqual(['POL_INPUT_INVALID']);
  });

  it('changes the bundle hash when a declared rule changes', () => {
    const renamed: PolicyBundle = {
      ...bundle,
      commands: {
        'test.command': {
          ...definition,
          rules: [
            { ...definition.rules[0], reasonCode: 'POL_OTHER' },
            ...definition.rules.slice(1),
          ],
        },
      },
    };
    expect(policyBundleHash(renamed)).not.toBe(policyBundleHash(bundle));
  });

  it('reports malformed bundle declarations', () => {
    expect(policyBundleProblems(bundle)).toEqual([]);
    const broken: PolicyBundle = {
      bundleId: 'Bad Id',
      version: 0,
      templates: [{ templateId: 't', version: 1, hash: 'nothex' }],
      commands: {
        a: { ...definition, command: 'b' },
        c: { command: 'c', requiredFacts: [], rules: [] },
        d: {
          ...definition,
          command: 'd',
          rules: [
            { ...definition.rules[1] },
            { ...definition.rules[0], reasonCode: 'lowercase' },
            { ...definition.rules[0] },
          ],
        },
      },
    };
    expect(policyBundleProblems(broken)).toEqual([
      'bundleId is invalid',
      'version must be a positive integer',
      'template t hash is invalid',
      'command a is registered under another name',
      'command c has no rules',
      'rule owner_is_alice depends on owner_present, which is not an earlier rule',
      'rule owner_present reason code lowercase is invalid',
      'command d repeats rule owner_present',
    ]);
  });
});

it('fails closed when a rule throws an uninspectable value', () => {
  const thrown = Proxy.revocable({}, {});
  thrown.revoke();
  const hostile = {
    ...bundle,
    commands: {
      'test.command': {
        ...definition,
        rules: [
          {
            ...definition.rules[0],
            id: 'hostile',
            reasonCode: 'DENY',
            description: 'probe',
            evaluate: () => {
              throw thrown.proxy;
            },
          },
        ],
      },
    },
  };
  expect(() => evaluatePolicy(hostile, 'test.command', allowed)).not.toThrow();
  expect(evaluatePolicy(hostile, 'test.command', allowed).reasonCodes).toEqual(['POL_RULE_ERROR']);
});
