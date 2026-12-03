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
import {
  MAX_DETAIL_LENGTH,
  recordPolicyInput,
  restorePolicyReplayInput,
  type RecordedInputResult,
  type PolicyEvaluationInput,
  type RecordedPolicyInput,
} from './policyInput';

export {
  normalizePolicyInput,
  policyFactProblem,
  type PolicyEvaluationInput,
  type RecordedPolicyInput,
} from './policyInput';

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

/** Digest that binds a decision to exactly the input it was made from. */
export function policyInputDigest(
  bundle: PolicyBundle,
  command: string,
  input: PolicyEvaluationInput,
): string {
  const definition = commandDefinition(bundle, command);
  return recordedInputDigest(
    bundle,
    command,
    recordPolicyInput(input, definition?.requiredFacts ?? []).recorded,
  );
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

function commandDefinition<F>(
  bundle: PolicyBundle,
  command: string,
): PolicyCommandDefinition<F> | undefined {
  return Object.prototype.hasOwnProperty.call(bundle.commands, command)
    ? (bundle.commands[command] as PolicyCommandDefinition<F>)
    : undefined;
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

/** Exception rendering must not execute methods or getters on a thrown value. */
function ruleFailureMessage(error: unknown): string {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function'))
    return String(error);
  try {
    const message = Object.getOwnPropertyDescriptor(error, 'message');
    if (message && 'value' in message && typeof message.value === 'string') return message.value;
  } catch {
    /* An uninspectable thrown value still produces a denial. */
  }
  return 'uninspectable rule failure';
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
  return evaluatePolicyRecord(bundle, command, rawInput).decision;
}

/** Capture a decision and its exact replay input in one inspection. */
export function evaluatePolicyRecord<F extends object>(
  bundle: PolicyBundle,
  command: string,
  rawInput: PolicyEvaluationInput<F>,
): { decision: PolicyDecision; input: RecordedPolicyInput } {
  const definition = commandDefinition<F>(bundle, command);
  const input = recordPolicyInput(rawInput, definition?.requiredFacts ?? []);
  return {
    decision: evaluateRecordedPolicyInput(bundle, command, definition, input),
    input: input.recorded,
  };
}

function evaluateRecordedPolicyInput<F extends object>(
  bundle: PolicyBundle,
  command: string,
  definition: PolicyCommandDefinition<F> | undefined,
  input: RecordedInputResult,
): PolicyDecision {
  if (input.status === 'envelope_invalid') {
    return failClosed(
      bundle,
      command,
      input.recorded,
      POLICY_ENGINE_REASON_CODES.inputInvalid,
      'input must be { kind: "facts" } or { kind: "unavailable" }',
    );
  }

  if (!definition) {
    return failClosed(
      bundle,
      command,
      input.recorded,
      POLICY_ENGINE_REASON_CODES.commandUnknown,
      `Policy bundle ${bundle.bundleId} v${bundle.version} has no command ${command}`,
    );
  }

  switch (input.status) {
    case 'unavailable':
      return failClosed(
        bundle,
        command,
        input.recorded,
        POLICY_ENGINE_REASON_CODES.inputUnavailable,
        input.recorded.detail,
      );
    case 'not_object':
      return failClosed(
        bundle,
        command,
        input.recorded,
        POLICY_ENGINE_REASON_CODES.inputMissing,
        'facts must be an object',
      );
    case 'missing':
      return failClosed(
        bundle,
        command,
        input.recorded,
        POLICY_ENGINE_REASON_CODES.inputMissing,
        `Missing facts: ${input.missing.join(', ')}`,
      );
    case 'invalid':
      return failClosed(
        bundle,
        command,
        input.recorded,
        POLICY_ENGINE_REASON_CODES.inputInvalid,
        input.problem,
      );
    case 'ok':
      break;
  }

  const frozenFacts = input.facts as F;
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
        input.recorded,
        POLICY_ENGINE_REASON_CODES.ruleError,
        `Rule ${rule.id} failed: ${ruleFailureMessage(error)}`,
        { failedRules: [...failedRules, rule.id], skippedRules },
      );
    }
    if (typeof passed !== 'boolean') {
      return failClosed(
        bundle,
        command,
        input.recorded,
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
    ...baseDecision(bundle, command, input.recorded),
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
  recordedInput: RecordedPolicyInput,
): boolean {
  const definition = commandDefinition(bundle, stored.command);
  const input = restorePolicyReplayInput(recordedInput, definition?.requiredFacts ?? []);
  if (!input) return false;
  const replayed = evaluateRecordedPolicyInput(bundle, stored.command, definition, input);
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
