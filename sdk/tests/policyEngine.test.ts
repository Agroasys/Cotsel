import {
  POLICY_DECISION_SCHEMA_VERSION,
  evaluatePolicy,
  policyBundleHash,
  policyBundleProblems,
  policyDecisionForUnavailableInput,
  policyInputDigest,
  reproducesPolicyDecision,
  type PolicyBundle,
  type PolicyCommandDefinition,
} from '../src/policy/policyEngine';

interface Facts {
  amount: number;
  limit: number;
  owner: string | null;
}

const definition: PolicyCommandDefinition<Facts> = {
  command: 'test.command',
  requiredFacts: ['amount', 'limit', 'owner'],
  rules: [
    {
      id: 'owner_present',
      reasonCode: 'POL_OWNER_REQUIRED',
      description: 'An owner is named.',
      evaluate: (f) => f.owner !== null,
    },
    {
      id: 'owner_is_alice',
      reasonCode: 'POL_OWNER_MISMATCH',
      description: 'The owner is alice.',
      dependsOn: ['owner_present'],
      evaluate: (f) => f.owner === 'alice',
    },
    {
      id: 'within_limit',
      reasonCode: 'POL_LIMIT_EXCEEDED',
      description: 'The amount is within the limit.',
      evaluate: (f) => f.amount <= f.limit,
    },
  ],
};

const bundle: PolicyBundle = {
  bundleId: 'test.bundle',
  version: 1,
  templates: [],
  commands: { 'test.command': definition },
};

const allowed: Facts = { amount: 5, limit: 10, owner: 'alice' };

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
      inputDigest: policyInputDigest(bundle, 'test.command', allowed),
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
    expect(reproducesPolicyDecision(bundle, stored, reordered)).toBe(true);
    expect(reproducesPolicyDecision(bundle, stored, { ...facts, amount: 9 })).toBe(false);
    expect(reproducesPolicyDecision({ ...bundle, version: 2 }, stored, facts)).toBe(false);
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
