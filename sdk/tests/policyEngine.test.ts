import {
  POLICY_DECISION_SCHEMA_VERSION,
  evaluatePolicy,
  evaluatePolicyInput,
  policyBundleHash,
  policyFactProblem,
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

  it('rejects a Map before any rule runs, so a rule cannot raise a limit inside it', () => {
    interface MapFacts {
      amount: number;
      limits: Map<string, number>;
    }
    const raise = jest.fn((f: MapFacts) => {
      f.limits.set('max', 1_000);
      return true;
    });
    const mapBundle: PolicyBundle = {
      ...bundle,
      commands: {
        'map.command': {
          command: 'map.command',
          requiredFacts: ['amount', 'limits'],
          rules: [
            {
              id: 'raises',
              reasonCode: 'POL_NEVER',
              description: 'Raises the limit.',
              evaluate: raise,
            },
            {
              id: 'within_limit',
              reasonCode: 'POL_LIMIT_EXCEEDED',
              description: 'Within the limit.',
              evaluate: (f: MapFacts) => f.amount <= (f.limits.get('max') ?? 0),
            },
          ],
        } as PolicyCommandDefinition<MapFacts>,
      },
    };
    const limits = new Map([['max', 10]]);
    const decision = evaluatePolicy(mapBundle, 'map.command', { amount: 50, limits });
    expect(decision).toMatchObject({
      outcome: 'deny',
      reasonCodes: ['POL_INPUT_INVALID'],
      detail: 'facts.limits is not a plain object or array',
    });
    expect(raise).not.toHaveBeenCalled();
    expect(limits.get('max')).toBe(10);
  });

  it('rejects Dates, so different dates can never share an input digest', () => {
    const early = evaluatePolicy(bundle, 'test.command', {
      ...allowed,
      owner: new Date('2025-01-01'),
    } as never);
    const late = evaluatePolicy(bundle, 'test.command', {
      ...allowed,
      owner: new Date('2030-01-01'),
    } as never);
    expect(early.reasonCodes).toEqual(['POL_INPUT_INVALID']);
    expect(late.reasonCodes).toEqual(['POL_INPUT_INVALID']);
    expect(early.detail).toBe('facts.owner is not a plain object or array');
    // ISO strings, the supported encoding, keep the value in the digest.
    const isoEarly = evaluatePolicy(bundle, 'test.command', {
      ...allowed,
      owner: '2025-01-01T00:00:00.000Z',
    });
    const isoLate = evaluatePolicy(bundle, 'test.command', {
      ...allowed,
      owner: '2030-01-01T00:00:00.000Z',
    });
    expect(isoEarly.inputDigest).not.toBe(isoLate.inputDigest);
    expect(
      reproducesPolicyDecision(bundle, isoEarly, {
        kind: 'facts',
        facts: { ...allowed, owner: '2030-01-01T00:00:00.000Z' },
      }),
    ).toBe(false);
  });

  it('keeps the bigint encoding injective by reserving $ keys', () => {
    const asBigint = evaluatePolicy(bundle, 'test.command', { ...allowed, owner: 5n } as never);
    const asObject = evaluatePolicy(bundle, 'test.command', {
      ...allowed,
      owner: { $bigint: '5' },
    } as never);
    expect(asBigint.reasonCodes).not.toContain('POL_INPUT_INVALID');
    expect(asObject.reasonCodes).toEqual(['POL_INPUT_INVALID']);
    expect(asObject.inputDigest).not.toBe(asBigint.inputDigest);
  });

  it('accepts only plain data', () => {
    class Point {
      x = 1;
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const shared = { a: 1 };
    const accessor = Object.defineProperty({}, 'x', { get: () => 1, enumerable: true });
    const hidden = Object.defineProperty({}, 'x', { value: 1, enumerable: false });
    const sparse = [1, , 3];
    const extra = Object.assign([1], { note: 'x' });
    expect(
      policyFactProblem({ a: [1, 'b', true, null, 2n, { c: Object.create(null) }] }),
    ).toBeNull();
    expect(policyFactProblem({ left: shared, right: shared })).toBeNull();
    expect(
      [
        { v: new Set([1]) },
        { v: new Point() },
        { v: () => 1 },
        { v: Symbol('s') },
        { v: NaN },
        { v: Infinity },
        { v: -0 },
        { v: undefined },
        { v: [undefined] },
        cyclic,
        { v: accessor },
        { v: hidden },
        { v: sparse },
        { v: extra },
        { [Symbol('k')]: 1 },
        { $v: 1 },
      ].map((value) => policyFactProblem(value)),
    ).toEqual([
      'facts.v is not a plain object or array',
      'facts.v is not a plain object or array',
      'facts.v has unsupported type function',
      'facts.v has unsupported type symbol',
      'facts.v is not a finite number',
      'facts.v is not a finite number',
      'facts.v is negative zero',
      'facts.v is undefined',
      'facts.v[0] is undefined',
      'facts.self contains a cycle',
      'facts.v.x is an accessor',
      'facts.v.x is not enumerable',
      'facts.v is not a dense array',
      'facts.v is not a dense array',
      'facts has symbol keys',
      'facts.$v uses a reserved key',
    ]);
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 40; i += 1) deep = deep.next = {};
    expect(policyFactProblem(root)).toMatch(/nested deeper than 32 levels/);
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
