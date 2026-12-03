/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Policy engine input (#941): the recorded input envelope and the plain-data
 * snapshot of facts that rules, hashing and replay see.
 */

/**
 * What a decision was made from: the loaded facts, or the reason they could
 * not be loaded. A decision record stores this, so replay takes the same path.
 */
export type PolicyEvaluationInput<F extends object = object> =
  { kind: 'facts'; facts: F } | { kind: 'unavailable'; detail: string };

export const MAX_DETAIL_LENGTH = 200;
const MAX_FACT_DEPTH = 32;

/** The input exactly as the engine records it (an unavailable detail is truncated). */
export function normalizePolicyInput<F extends object>(
  input: PolicyEvaluationInput<F>,
): PolicyEvaluationInput<F> {
  return input.kind === 'unavailable'
    ? {
        kind: 'unavailable',
        detail: (typeof input.detail === 'string' ? input.detail : '').slice(0, MAX_DETAIL_LENGTH),
      }
    : input;
}

/**
 * An input the engine refused to evaluate (a malformed envelope or facts that
 * are not plain data). The rejection status, problem and any missing-fact names are hashed under
 * their own kind. Rejections never share a digest with loaded facts or load failures.
 */
export interface RejectedPolicyInput {
  kind: 'rejected';
  status: 'envelope_invalid' | 'not_object' | 'missing' | 'invalid';
  problem: string;
  missing?: readonly string[];
}

export type RecordedPolicyInput = PolicyEvaluationInput | RejectedPolicyInput;

type Snapshot = { ok: true; value: unknown } | { ok: false; problem: string };

/**
 * Facts are plain data: null, booleans, strings, finite numbers, bigints,
 * native dense arrays and plain objects with enumerable data properties.
 * Anything else (a Map, Set, Date, Array subclass or other class instance, a
 * function, a symbol, an accessor, a cycle, NaN, -0, `undefined`, or a key
 * starting with `$`, which the canonical encoding reserves) cannot be frozen
 * or hashed without losing information, so it is rejected before any rule runs.
 *
 * The check reads only property descriptors. It never invokes a getter or a
 * method of the input, and a value whose inspection throws (for example a
 * Proxy trap) is rejected.
 *
 * Returns the first problem found, or null when the value is plain data.
 */
export function policyFactProblem(value: unknown, path = 'facts'): string | null {
  const result = safeSnapshot(value, path);
  return result.ok ? null : result.problem;
}

/** Render inspection failures without reading properties on a thrown input value. */
function inspectionErrorKind(error: unknown): string {
  try {
    const prototype: unknown = Object.getPrototypeOf(error);
    for (const builtin of [
      Error,
      TypeError,
      RangeError,
      ReferenceError,
      SyntaxError,
      URIError,
      EvalError,
    ])
      if (prototype === builtin.prototype) return builtin.name;
  } catch {
    /* A revoked Proxy or hostile trap is itself uninspectable. */
  }
  return 'error';
}

function safeSnapshot(value: unknown, path: string): Snapshot {
  try {
    return snapshot(value, path, 0, new Set());
  } catch (error) {
    return {
      ok: false,
      problem: `${path} could not be inspected: ${inspectionErrorKind(error)}`,
    };
  }
}

/**
 * Validate a value and build a frozen native copy of it from its data
 * descriptors. Rules, hashing and replay see only the copy.
 */
function snapshot(value: unknown, path: string, depth: number, ancestors: Set<object>): Snapshot {
  if (value === null) return { ok: true, value };
  switch (typeof value) {
    case 'boolean':
    case 'string':
    case 'bigint':
      return { ok: true, value };
    case 'number':
      if (!Number.isFinite(value)) return { ok: false, problem: `${path} is not a finite number` };
      if (Object.is(value, -0)) return { ok: false, problem: `${path} is negative zero` };
      return { ok: true, value };
    case 'object':
      break;
    default:
      return { ok: false, problem: `${path} has unsupported type ${typeof value}` };
  }

  const object = value;
  if (depth >= MAX_FACT_DEPTH)
    return { ok: false, problem: `${path} is nested deeper than ${MAX_FACT_DEPTH} levels` };
  if (ancestors.has(object)) return { ok: false, problem: `${path} contains a cycle` };

  const isArray = Array.isArray(object);
  const prototype: unknown = Object.getPrototypeOf(object);
  if (
    isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
  )
    return { ok: false, problem: `${path} is not a plain object or array` };

  const descriptors = Object.getOwnPropertyDescriptors(object);
  if (Object.getOwnPropertySymbols(descriptors).length > 0)
    return { ok: false, problem: `${path} has symbol keys` };
  const keys = Object.keys(descriptors).filter((key) => !(isArray && key === 'length'));
  if (isArray) {
    const lengthDescriptor = descriptors.length as PropertyDescriptor | undefined;
    const length: unknown = lengthDescriptor?.value;
    if (
      typeof length !== 'number' ||
      keys.length !== length ||
      keys.some((key, index) => key !== String(index))
    )
      return { ok: false, problem: `${path} is not a dense array` };
  }

  ancestors.add(object);
  try {
    const children: [string, unknown][] = [];
    for (const key of keys) {
      const descriptor = descriptors[key];
      const child = isArray ? `${path}[${key}]` : `${path}.${key}`;
      if (!isArray && key.startsWith('$'))
        return { ok: false, problem: `${child} uses a reserved key` };
      if (!('value' in descriptor)) return { ok: false, problem: `${child} is an accessor` };
      if (!descriptor.enumerable) return { ok: false, problem: `${child} is not enumerable` };
      if (descriptor.value === undefined) return { ok: false, problem: `${child} is undefined` };
      const result = snapshot(descriptor.value, child, depth + 1, ancestors);
      if (!result.ok) return result;
      children.push([key, result.value]);
    }
    if (isArray) return { ok: true, value: Object.freeze(children.map(([, child]) => child)) };
    const copy: Record<string, unknown> = {};
    for (const [key, child] of children)
      Object.defineProperty(copy, key, { value: child, enumerable: true });
    return { ok: true, value: Object.freeze(copy) };
  } finally {
    ancestors.delete(object);
  }
}

export type RecordedInputResult =
  | { status: 'envelope_invalid'; recorded: RecordedPolicyInput }
  | { status: 'unavailable'; recorded: PolicyEvaluationInput & { kind: 'unavailable' } }
  | { status: 'not_object'; recorded: RecordedPolicyInput }
  | { status: 'missing'; recorded: RecordedPolicyInput; missing: string[] }
  | { status: 'invalid'; recorded: RecordedPolicyInput; problem: string }
  | { status: 'ok'; recorded: RecordedPolicyInput; facts: object };

function dataValue(object: object, key: string): { found: boolean; value?: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor) return { found: false };
  if (!('value' in descriptor)) throw new TypeError(`${key} is an accessor`);
  return { found: true, value: descriptor.value };
}

/**
 * Turn a caller's input into what the engine records and evaluates. Only
 * descriptors are read: no getter or input method is invoked. Proxy inspection can execute traps;
 * any exception from inspection is rejected.
 */
export function recordPolicyInput(
  rawInput: unknown,
  requiredFacts: readonly string[],
): RecordedInputResult {
  const envelopeInvalid: RecordedInputResult = {
    status: 'envelope_invalid',
    recorded: { kind: 'rejected', status: 'envelope_invalid', problem: 'invalid input envelope' },
  };
  let kind: unknown;
  let payload: unknown;
  try {
    if (!rawInput || typeof rawInput !== 'object') return envelopeInvalid;
    kind = dataValue(rawInput, 'kind').value;
    if (kind === 'unavailable') payload = dataValue(rawInput, 'detail').value;
    else if (kind === 'facts') payload = dataValue(rawInput, 'facts').value;
    else return envelopeInvalid;
  } catch {
    return envelopeInvalid;
  }

  if (kind === 'unavailable') {
    if (typeof payload !== 'string') return envelopeInvalid;
    return {
      status: 'unavailable',
      recorded: { kind: 'unavailable', detail: payload.slice(0, MAX_DETAIL_LENGTH) },
    };
  }

  const facts = payload;
  if (!facts || typeof facts !== 'object')
    return {
      status: 'not_object',
      recorded: { kind: 'rejected', status: 'not_object', problem: 'facts is not an object' },
    };

  let captured: object;
  try {
    if (Array.isArray(facts))
      return {
        status: 'not_object',
        recorded: { kind: 'rejected', status: 'not_object', problem: 'facts is not an object' },
      };
    const descriptors = Object.getOwnPropertyDescriptors(facts);
    const missing = requiredFacts.filter((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(descriptors, name)?.value as
        PropertyDescriptor | undefined;
      return !descriptor || ('value' in descriptor && descriptor.value === undefined);
    });
    if (missing.length > 0) {
      // Record the facts that are present; `undefined` cannot be encoded.
      const present: PropertyDescriptorMap = Object.create(null) as PropertyDescriptorMap;
      for (const key of Reflect.ownKeys(descriptors)) {
        const descriptor = descriptors[key as string];
        if (!('value' in descriptor) || descriptor.value !== undefined)
          present[key as string] = descriptor;
      }
      const copied = safeSnapshot(
        Object.defineProperties(
          Object.create(Object.getPrototypeOf(facts) as object | null),
          present,
        ),
        'facts',
      );
      return {
        status: 'missing',
        missing,
        recorded: copied.ok
          ? { kind: 'facts', facts: copied.value as object }
          : { kind: 'rejected', status: 'missing', missing, problem: copied.problem },
      };
    }
    // Evaluate and record the same descriptors whose required fields were checked.
    captured = Object.defineProperties(
      Object.create(Object.getPrototypeOf(facts) as object | null),
      descriptors,
    );
  } catch (error) {
    const problem = `facts could not be inspected: ${inspectionErrorKind(error)}`;
    return {
      status: 'invalid',
      problem,
      recorded: { kind: 'rejected', status: 'invalid', problem },
    };
  }

  const copied = safeSnapshot(captured, 'facts');
  if (!copied.ok)
    // Unencodable facts cannot be hashed faithfully; the digest binds the rejection instead.
    return {
      status: 'invalid',
      problem: copied.problem,
      recorded: { kind: 'rejected', status: 'invalid', problem: copied.problem },
    };
  return {
    status: 'ok',
    facts: copied.value as object,
    recorded: { kind: 'facts', facts: copied.value as object },
  };
}

/** Restore recorded denial metadata for audit replay only, never live authorization. */
export function restorePolicyReplayInput(
  rawInput: unknown,
  requiredFacts: readonly string[],
): RecordedInputResult | null {
  try {
    if (!rawInput || typeof rawInput !== 'object') return null;
    const kind = dataValue(rawInput, 'kind').value;
    if (kind === 'facts' || kind === 'unavailable')
      return recordPolicyInput(rawInput, requiredFacts);
    if (kind !== 'rejected') return null;
  } catch {
    return null;
  }
  const copied = safeSnapshot(rawInput, 'recorded input');
  if (
    !copied.ok ||
    !copied.value ||
    typeof copied.value !== 'object' ||
    Array.isArray(copied.value)
  )
    return null;
  const value = copied.value as Record<string, unknown>;
  if (value.kind !== 'rejected') return null;
  const { status, problem, missing } = value;
  const keys =
    status === 'missing' ? ['kind', 'status', 'problem', 'missing'] : ['kind', 'status', 'problem'];
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key)) ||
    typeof problem !== 'string'
  )
    return null;
  if (status === 'missing') {
    if (
      !Array.isArray(missing) ||
      missing.length === 0 ||
      missing.some((name) => typeof name !== 'string' || !requiredFacts.includes(name))
    )
      return null;
    return { status, missing, recorded: value as unknown as RejectedPolicyInput };
  }
  if (status === 'invalid')
    return { status, problem, recorded: value as unknown as RejectedPolicyInput };
  if (
    (status === 'envelope_invalid' && problem === 'invalid input envelope') ||
    (status === 'not_object' && problem === 'facts is not an object')
  )
    return { status, recorded: value as unknown as RejectedPolicyInput };
  return null;
}
