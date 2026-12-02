import {
  evaluatePolicy,
  evaluatePolicyInput,
  policyFactProblem,
  policyInputDigest,
  reproducesPolicyDecision,
  type PolicyBundle,
  type PolicyCommandDefinition,
} from '../src/policy/policyEngine';
import { allowed, bundle, type Facts } from './fixtures/policyTestBundle';

describe('policy engine fact boundary', () => {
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

  describe('the plain-data boundary never runs input code', () => {
    interface LimitFacts {
      amount: number;
      limits: number[];
    }
    const limitBundle: PolicyBundle = {
      ...bundle,
      commands: {
        'limit.command': {
          command: 'limit.command',
          requiredFacts: ['amount', 'limits'],
          rules: [
            {
              id: 'within_limit',
              reasonCode: 'POL_LIMIT_EXCEEDED',
              description: 'The amount is within the first limit.',
              evaluate: (f: LimitFacts) => f.amount <= f.limits[0],
            },
          ],
        } as PolicyCommandDefinition<LimitFacts>,
      },
    };

    it('rejects an Array subclass whose map() would raise the limit', () => {
      const mapCalls = jest.fn();
      class Limits extends Array<number> {
        map<U>(fn: (value: number, index: number, array: number[]) => U): U[] {
          mapCalls();
          return [1_000].map(fn);
        }
      }
      const limits = new Limits();
      limits.push(10);
      expect(policyFactProblem(limits)).toBe('facts is not a plain object or array');

      const decision = evaluatePolicy(limitBundle, 'limit.command', { amount: 50, limits });
      expect(decision).toMatchObject({
        outcome: 'deny',
        reasonCodes: ['POL_INPUT_INVALID'],
        detail: 'facts.limits is not a plain object or array',
      });
      expect(
        evaluatePolicy(limitBundle, 'limit.command', {
          amount: 50,
          limits: [[10], limits],
        } as never).reasonCodes,
      ).toEqual(['POL_INPUT_INVALID']);
      policyInputDigest(limitBundle, 'limit.command', {
        kind: 'facts',
        facts: { amount: 50, limits },
      });
      evaluatePolicy(bundle, 'unknown.command', { limits } as never);
      expect(mapCalls).not.toHaveBeenCalled();

      // The same values as a native array are still denied on their merits.
      expect(
        evaluatePolicy(limitBundle, 'limit.command', { amount: 50, limits: [10] }),
      ).toMatchObject({ outcome: 'deny', reasonCodes: ['POL_LIMIT_EXCEEDED'] });
    });

    it('rejects getters on required and other facts without invoking them', () => {
      const throwing = jest.fn(() => {
        throw new Error('boom');
      });
      const quiet = jest.fn(() => 'alice');
      const facts = Object.defineProperties(
        { amount: 1 },
        {
          limit: { get: throwing, enumerable: true },
          owner: { get: quiet, enumerable: true },
        },
      ) as Facts;

      let decision: ReturnType<typeof evaluatePolicy> | undefined;
      expect(() => {
        decision = evaluatePolicy(bundle, 'test.command', facts);
      }).not.toThrow();
      expect(decision).toMatchObject({
        outcome: 'deny',
        reasonCodes: ['POL_INPUT_INVALID'],
        detail: 'facts.limit is an accessor',
      });
      expect(reproducesPolicyDecision(bundle, decision!, { kind: 'facts', facts })).toBe(true);
      policyInputDigest(bundle, 'test.command', { kind: 'facts', facts });
      expect(throwing).not.toHaveBeenCalled();
      expect(quiet).not.toHaveBeenCalled();
    });

    it('does not invoke getters when another required fact is missing', () => {
      const throwing = jest.fn(() => {
        throw new Error('boom');
      });
      const quiet = jest.fn(() => 10);
      const facts = Object.defineProperties(
        { amount: 1 },
        {
          limit: { get: quiet, enumerable: true },
          extra: { get: throwing, enumerable: true },
        },
      ) as unknown as Facts;
      const decision = evaluatePolicy(bundle, 'test.command', facts);
      expect(decision).toMatchObject({
        outcome: 'deny',
        reasonCodes: ['POL_INPUT_MISSING'],
        detail: 'Missing facts: owner',
      });
      // The present facts include an accessor, so the digest binds a rejection, not values.
      expect(decision.inputDigest).not.toBe(
        evaluatePolicy(bundle, 'test.command', { amount: 1, limit: 10 } as unknown as Facts)
          .inputDigest,
      );
      expect(throwing).not.toHaveBeenCalled();
      expect(quiet).not.toHaveBeenCalled();
    });

    it('denies revoked proxies without throwing during array inspection', () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      let decision: ReturnType<typeof evaluatePolicy> | undefined;
      expect(() => {
        decision = evaluatePolicy(bundle, 'test.command', proxy as Facts);
      }).not.toThrow();
      expect(decision).toMatchObject({ outcome: 'deny', reasonCodes: ['POL_INPUT_INVALID'] });
      expect(policyFactProblem(proxy)).toBe('facts could not be inspected: TypeError');
    });

    it('records an own __proto__ fact when another required fact is missing', () => {
      const facts = Object.defineProperty({ amount: 1, limit: 10 }, '__proto__', {
        value: { reference: 'first' },
        enumerable: true,
      });
      const other = Object.defineProperty({ amount: 1, limit: 10 }, '__proto__', {
        value: { reference: 'second' },
        enumerable: true,
      });
      const stored = evaluatePolicy(bundle, 'test.command', facts as Facts);
      expect(stored.reasonCodes).toEqual(['POL_INPUT_MISSING']);
      expect(evaluatePolicy(bundle, 'test.command', other as Facts).inputDigest).not.toBe(
        stored.inputDigest,
      );
      expect(reproducesPolicyDecision(bundle, stored, { kind: 'facts', facts: other })).toBe(false);
    });

    it('rejects nested object and array accessors without invoking them', () => {
      const getter = jest.fn(() => {
        throw new Error('nested getter');
      });
      const nested = Object.defineProperty({}, 'value', { get: getter, enumerable: true });
      const array = Object.defineProperty([10], '0', { get: getter, enumerable: true });
      for (const extra of [nested, [nested], array]) {
        expect(evaluatePolicy(bundle, 'test.command', { ...allowed, extra }).reasonCodes).toEqual([
          'POL_INPUT_INVALID',
        ]);
      }
      expect(getter).not.toHaveBeenCalled();
    });

    it('preserves decisions for frozen facts and dense native arrays', () => {
      const extra = Object.freeze([Object.freeze({ value: 1 }), 2n, null]);
      const facts = Object.freeze({ ...allowed, extra });
      expect(policyFactProblem(facts)).toBeNull();
      const stored = evaluatePolicy(bundle, 'test.command', facts);
      expect(stored.outcome).toBe('allow');
      expect(
        evaluatePolicy(bundle, 'test.command', { ...allowed, extra: [{ value: 1 }, 2n, null] }),
      ).toEqual(stored);
      expect(reproducesPolicyDecision(bundle, stored, { kind: 'facts', facts })).toBe(true);
    });

    it('rejects accessor envelopes and inputs whose inspection throws', () => {
      const kind = jest.fn(() => 'facts');
      const envelope = Object.defineProperty({ facts: allowed }, 'kind', {
        get: kind,
        enumerable: true,
      });
      expect(evaluatePolicyInput(bundle, 'test.command', envelope as never).reasonCodes).toEqual([
        'POL_INPUT_INVALID',
      ]);
      expect(kind).not.toHaveBeenCalled();

      const hostile = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('trap');
          },
          getOwnPropertyDescriptor() {
            throw new Error('trap');
          },
        },
      );
      let decision: ReturnType<typeof evaluatePolicy> | undefined;
      expect(() => {
        decision = evaluatePolicy(bundle, 'test.command', hostile as Facts);
      }).not.toThrow();
      expect(decision).toMatchObject({ outcome: 'deny', reasonCodes: ['POL_INPUT_INVALID'] });
      expect(policyFactProblem(hostile)).toBe('facts could not be inspected: Error');
    });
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
});

it('fails closed when a hostile inspection throws an uninspectable value', () => {
  const thrown = Proxy.revocable({}, {});
  thrown.revoke();
  const hostile = new Proxy(
    { ...allowed },
    {
      ownKeys() {
        throw thrown.proxy;
      },
    },
  );
  expect(() => evaluatePolicy(bundle, 'test.command', hostile)).not.toThrow();
  expect(evaluatePolicy(bundle, 'test.command', hostile).outcome).toBe('deny');
});
