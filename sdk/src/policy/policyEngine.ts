/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Deterministic policy engine (#941).
 *
 * One evaluator decides whether a settlement command may proceed. It is pure:
 * callers load the input facts, the evaluator reads only those facts, and the
 * same facts under the same bundle always produce the same decision. Every
 * failure mode denies: an unknown command, a missing fact, a rule that throws
 * or returns something other than a boolean, and a fact load that failed.
 *
 * The contract stays authoritative on-chain. This engine decides whether
 * Cotsel may submit a command; it never decides what the chain accepts.
 */
import { canonicalExecutionHash } from '../execution/verification';

export const POLICY_DECISION_SCHEMA_VERSION = 'cotsel.policy-decision.v1';

/** Reason codes the engine itself produces, independent of any bundle. */
export const POLICY_ENGINE_REASON_CODES = Object.freeze({
  commandUnknown: 'POL_COMMAND_UNKNOWN',
  inputMissing: 'POL_INPUT_MISSING',
  inputUnavailable: 'POL_INPUT_UNAVAILABLE',
  inputInvalid: 'POL_INPUT_INVALID',
  ruleError: 'POL_RULE_ERROR',
});

export type PolicyOutcome = 'allow' | 'deny';

export interface PolicyRule<F> {
  /** Stable rule identifier, unique within its command. */
  id: string;
  /** Reason code reported when the rule fails. */
  reasonCode: string;
  /** What the rule requires, in one sentence. */
  description: string;
  /**
   * Rules that must pass before this rule is evaluated. A rule whose
   * dependency failed or was skipped is skipped, and is reported as skipped.
   */
  dependsOn?: readonly string[];
  /** Returns true when the command satisfies the rule. Must be pure. */
  evaluate(facts: Readonly<F>): boolean;
}

export interface PolicyCommandDefinition<F> {
  command: string;
  /** Facts that must be present (not `undefined`). `null` is an explicit value. */
  requiredFacts: readonly (keyof F & string)[];
  /** Evaluated in order; the order of reason codes follows it. */
  rules: readonly PolicyRule<F>[];
}

export interface PolicyTemplateBinding {
  templateId: string;
  version: number;
  hash: string;
}

export interface PolicyBundle {
  bundleId: string;
  version: number;
  /** Settlement templates this bundle governs (#940). */
  templates: readonly PolicyTemplateBinding[];
  /** Each command owns its fact type; `never` accepts any of them. */
  commands: Readonly<Record<string, PolicyCommandDefinition<never>>>;
}

export interface PolicyDecision {
  schemaVersion: typeof POLICY_DECISION_SCHEMA_VERSION;
  bundleId: string;
  bundleVersion: number;
  bundleHash: string;
  command: string;
  outcome: PolicyOutcome;
  /** Ordered reason codes of every failed rule, or the engine reason for a fail-closed deny. */
  reasonCodes: string[];
  failedRules: string[];
  skippedRules: string[];
  /** SHA-256 over the canonical bundle identity, command and recorded input. */
  inputDigest: string;
  /** Present only for a fail-closed deny: what was missing or failed. */
  detail?: string;
}

/**
 * SHA-256 over the bundle's declared shape: identity, templates, commands,
 * required facts and each rule's id, reason code and dependencies. Rule logic
 * is code, so any change to it must also change `version`.
 */
export function policyBundleHash(bundle: PolicyBundle): string {
  return canonicalExecutionHash({
    bundleId: bundle.bundleId,
    version: bundle.version,
    templates: bundle.templates,
    commands: Object.fromEntries(
      Object.entries(bundle.commands).map(([name, definition]) => [
        name,
        {
          requiredFacts: [...definition.requiredFacts],
          rules: definition.rules.map((rule) => ({
            id: rule.id,
            reasonCode: rule.reasonCode,
            dependsOn: rule.dependsOn ? [...rule.dependsOn] : [],
          })),
        },
      ]),
    ),
  });
}

/**
 * What a decision was made from: the loaded facts, or the reason they could
 * not be loaded. A decision record stores this, so replay takes the same path.
 */
export type PolicyEvaluationInput<F extends object = object> =
  { kind: 'facts'; facts: F } | { kind: 'unavailable'; detail: string };

const MAX_DETAIL_LENGTH = 200;
const MAX_FACT_DEPTH = 32;

/** The input exactly as the engine records it (an unavailable detail is truncated). */
export function normalizePolicyInput<F extends object>(
  input: PolicyEvaluationInput<F>,
): PolicyEvaluationInput<F> {
  return input.kind === 'unavailable'
    ? { kind: 'unavailable', detail: String(input.detail).slice(0, MAX_DETAIL_LENGTH) }
    : input;
}

/**
 * An input the engine refused to evaluate (a malformed envelope or facts that
 * are not plain data). Only the problem is hashed, under its own kind, so a
 * rejection never shares a digest with loaded facts or a load failure.
 */
interface RejectedPolicyInput {
  kind: 'rejected';
  problem: string;
}

type RecordedPolicyInput = PolicyEvaluationInput | RejectedPolicyInput;

/** Digest that binds a decision to exactly the input it was made from. */
export function policyInputDigest(
  bundle: PolicyBundle,
  command: string,
  input: PolicyEvaluationInput,
): string {
  return recordedInputDigest(bundle, command, normalizePolicyInput(input));
}

function recordedInputDigest(
  bundle: PolicyBundle,
  command: string,
  input: RecordedPolicyInput,
): string {
  return canonicalExecutionHash({
    schemaVersion: POLICY_DECISION_SCHEMA_VERSION,
    bundleId: bundle.bundleId,
    bundleVersion: bundle.version,
    command,
    input,
  });
}

/**
 * Facts are plain data: null, booleans, strings, finite numbers, bigints,
 * dense arrays and plain objects with enumerable data properties. Anything
 * else (a Map, Set, Date or other class instance, a function, a symbol, an
 * accessor, a cycle, NaN, -0, `undefined`, or a key starting with `$`, which
 * the canonical encoding reserves) cannot be frozen or hashed without losing
 * information, so it is rejected before any rule runs.
 *
 * Returns the first problem found, or null when the value is plain data.
 */
export function policyFactProblem(value: unknown, path = 'facts'): string | null {
  return factProblem(value, path, 0, new Set());
}

function factProblem(
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
): string | null {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
    case 'string':
    case 'bigint':
      return null;
    case 'number':
      if (!Number.isFinite(value)) return `${path} is not a finite number`;
      if (Object.is(value, -0)) return `${path} is negative zero`;
      return null;
    case 'object':
      break;
    default:
      return `${path} has unsupported type ${typeof value}`;
  }

  const object = value;
  if (depth >= MAX_FACT_DEPTH) return `${path} is nested deeper than ${MAX_FACT_DEPTH} levels`;
  if (ancestors.has(object)) return `${path} contains a cycle`;
  if (Object.getOwnPropertySymbols(object).length > 0) return `${path} has symbol keys`;

  const isArray = Array.isArray(object);
  const prototype = Object.getPrototypeOf(object);
  if (!isArray && prototype !== Object.prototype && prototype !== null)
    return `${path} is not a plain object or array`;

  const descriptors = Object.getOwnPropertyDescriptors(object);
  const keys = Object.keys(descriptors).filter((key) => !(isArray && key === 'length'));
  if (isArray) {
    const length = (object as unknown[]).length;
    if (keys.length !== length || keys.some((key, index) => key !== String(index)))
      return `${path} is not a dense array`;
  }

  ancestors.add(object);
  try {
    for (const key of keys) {
      const descriptor = descriptors[key];
      const child = isArray ? `${path}[${key}]` : `${path}.${key}`;
      if (!isArray && key.startsWith('$')) return `${child} uses a reserved key`;
      if (!('value' in descriptor)) return `${child} is an accessor`;
      if (!descriptor.enumerable) return `${child} is not enumerable`;
      if (descriptor.value === undefined) return `${child} is undefined`;
      const problem = factProblem(descriptor.value, child, depth + 1, ancestors);
      if (problem) return problem;
    }
  } finally {
    ancestors.delete(object);
  }
  return null;
}

/** A frozen deep copy of validated plain data. */
function frozenCopy<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy)) as T;
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([key, child]) => [key, frozenCopy(child)])),
  ) as T;
}

function baseDecision(
  bundle: PolicyBundle,
  command: string,
  input: RecordedPolicyInput,
): Omit<PolicyDecision, 'outcome' | 'reasonCodes' | 'failedRules' | 'skippedRules'> {
  return {
    schemaVersion: POLICY_DECISION_SCHEMA_VERSION,
    bundleId: bundle.bundleId,
    bundleVersion: bundle.version,
    bundleHash: policyBundleHash(bundle),
    command,
    inputDigest: recordedInputDigest(bundle, command, input),
  };
}

function failClosed(
  bundle: PolicyBundle,
  command: string,
  input: RecordedPolicyInput,
  reasonCode: string,
  detail: string,
  evaluated: { failedRules?: string[]; skippedRules?: string[] } = {},
): PolicyDecision {
  return {
    ...baseDecision(bundle, command, input),
    outcome: 'deny',
    reasonCodes: [reasonCode],
    failedRules: evaluated.failedRules ?? [],
    skippedRules: evaluated.skippedRules ?? [],
    detail: detail.slice(0, MAX_DETAIL_LENGTH),
  };
}

/**
 * The decision for a command whose facts could not be loaded (a read error or
 * a timeout). Callers use it instead of evaluating with partial facts, and
 * record `{ kind: 'unavailable', detail }` as the decision's input.
 */
export function policyDecisionForUnavailableInput(
  bundle: PolicyBundle,
  command: string,
  detail: string,
): PolicyDecision {
  return evaluatePolicyInput(bundle, command, { kind: 'unavailable', detail });
}

/** Evaluate one command against a bundle. Pure and deterministic. */
export function evaluatePolicy<F extends object>(
  bundle: PolicyBundle,
  command: string,
  facts: F,
): PolicyDecision {
  return evaluatePolicyInput(bundle, command, { kind: 'facts', facts });
}

/** Evaluate a recorded input: loaded facts, or a fact load that failed. */
export function evaluatePolicyInput<F extends object>(
  bundle: PolicyBundle,
  command: string,
  rawInput: PolicyEvaluationInput<F>,
): PolicyDecision {
  if (
    !rawInput ||
    typeof rawInput !== 'object' ||
    (rawInput.kind !== 'facts' && rawInput.kind !== 'unavailable')
  ) {
    return failClosed(
      bundle,
      command,
      { kind: 'rejected', problem: 'invalid input envelope' },
      POLICY_ENGINE_REASON_CODES.inputInvalid,
      'input must be { kind: "facts" } or { kind: "unavailable" }',
    );
  }
  const input = normalizePolicyInput(rawInput);

  const definition = Object.prototype.hasOwnProperty.call(bundle.commands, command)
    ? (bundle.commands[command] as PolicyCommandDefinition<F>)
    : undefined;
  if (!definition) {
    return failClosed(
      bundle,
      command,
      input,
      POLICY_ENGINE_REASON_CODES.commandUnknown,
      `Policy bundle ${bundle.bundleId} v${bundle.version} has no command ${command}`,
    );
  }

  if (input.kind === 'unavailable') {
    return failClosed(
      bundle,
      command,
      input,
      POLICY_ENGINE_REASON_CODES.inputUnavailable,
      input.detail,
    );
  }

  const facts = input.facts as unknown;
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) {
    return failClosed(
      bundle,
      command,
      { kind: 'rejected', problem: 'facts is not an object' },
      POLICY_ENGINE_REASON_CODES.inputMissing,
      'facts must be an object',
    );
  }
  const missing = definition.requiredFacts.filter(
    (name) => (facts as Record<string, unknown>)[name] === undefined,
  );
  if (missing.length > 0) {
    // Hash the facts that are present; `undefined` cannot be encoded.
    const present = Object.fromEntries(
      Object.entries(facts).filter(([, value]) => value !== undefined),
    );
    const problem = policyFactProblem(present);
    return failClosed(
      bundle,
      command,
      problem ? { kind: 'rejected', problem } : { kind: 'facts', facts: present },
      POLICY_ENGINE_REASON_CODES.inputMissing,
      `Missing facts: ${missing.join(', ')}`,
    );
  }

  const problem = policyFactProblem(facts);
  if (problem) {
    // Unencodable facts cannot be hashed faithfully; the digest binds the rejection instead.
    return failClosed(
      bundle,
      command,
      { kind: 'rejected', problem },
      POLICY_ENGINE_REASON_CODES.inputInvalid,
      problem,
    );
  }

  const frozenFacts = frozenCopy(facts) as F;
  const failedRules: string[] = [];
  const skippedRules: string[] = [];
  const reasonCodes: string[] = [];
  const blocked = new Set<string>();

  for (const rule of definition.rules) {
    if (rule.dependsOn?.some((dependency) => blocked.has(dependency))) {
      skippedRules.push(rule.id);
      blocked.add(rule.id);
      continue;
    }

    let passed: unknown;
    try {
      passed = rule.evaluate(frozenFacts);
    } catch (error) {
      return failClosed(
        bundle,
        command,
        input,
        POLICY_ENGINE_REASON_CODES.ruleError,
        `Rule ${rule.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        { failedRules: [...failedRules, rule.id], skippedRules },
      );
    }
    if (typeof passed !== 'boolean') {
      return failClosed(
        bundle,
        command,
        input,
        POLICY_ENGINE_REASON_CODES.ruleError,
        `Rule ${rule.id} returned a non-boolean result`,
        { failedRules: [...failedRules, rule.id], skippedRules },
      );
    }
    if (!passed) {
      failedRules.push(rule.id);
      blocked.add(rule.id);
      if (!reasonCodes.includes(rule.reasonCode)) reasonCodes.push(rule.reasonCode);
    }
  }

  return {
    ...baseDecision(bundle, command, input),
    outcome: failedRules.length === 0 ? 'allow' : 'deny',
    reasonCodes,
    failedRules,
    skippedRules,
  };
}

/**
 * Re-evaluate a recorded input and report whether the stored decision is
 * reproduced exactly, including its digest, reasons and detail. Used to
 * audit decision records.
 */
export function reproducesPolicyDecision(
  bundle: PolicyBundle,
  stored: PolicyDecision,
  recordedInput: PolicyEvaluationInput,
): boolean {
  const replayed = evaluatePolicyInput(bundle, stored.command, recordedInput);
  return canonicalExecutionHash(replayed) === canonicalExecutionHash(stored);
}

/** Problems with a bundle's declaration; an empty list means it is well formed. */
export function policyBundleProblems(bundle: PolicyBundle): string[] {
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(bundle.bundleId)) problems.push('bundleId is invalid');
  if (!Number.isInteger(bundle.version) || bundle.version < 1)
    problems.push('version must be a positive integer');
  for (const template of bundle.templates) {
    if (!/^0x[0-9a-f]{64}$/.test(template.hash))
      problems.push(`template ${template.templateId} hash is invalid`);
  }
  for (const [name, definition] of Object.entries(bundle.commands)) {
    if (definition.command !== name)
      problems.push(`command ${name} is registered under another name`);
    if (definition.rules.length === 0) problems.push(`command ${name} has no rules`);
    const seen = new Set<string>();
    for (const rule of definition.rules) {
      if (seen.has(rule.id)) problems.push(`command ${name} repeats rule ${rule.id}`);
      if (!/^POL_[A-Z0-9_]+$/.test(rule.reasonCode))
        problems.push(`rule ${rule.id} reason code ${rule.reasonCode} is invalid`);
      for (const dependency of rule.dependsOn ?? []) {
        if (!seen.has(dependency))
          problems.push(`rule ${rule.id} depends on ${dependency}, which is not an earlier rule`);
      }
      seen.add(rule.id);
    }
  }
  return problems;
}
