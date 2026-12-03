/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Compliance rules of policy bundle v1 (#941): decision creation and the
 * oracle-progression block and resume controls. Each rule restates an
 * existing check, with the same outcome, in the same order.
 */
import type { PolicyRule } from './policyEngine';
import { SETTLEMENT_POLICY_REASON_CODES as R } from './settlementPolicyCodes';

// ---------------------------------------------------------------------------
// Gateway compliance: compliance.decision.create
// Restates validateComplianceDecisionCreateRequest (the decision rules only;
// field shape stays input validation).
// ---------------------------------------------------------------------------

export const COMPLIANCE_DENY_ONLY_REASON_CODES = Object.freeze([
  'CMP_KYB_FAILED',
  'CMP_KYT_FAILED',
  'CMP_SANCTIONS_MATCH',
  'CMP_PROVIDER_UNAVAILABLE',
  'CMP_PROVIDER_TIMEOUT',
  'CMP_AUDIT_WRITE_FAILED',
] as const);

export const COMPLIANCE_OVERRIDE_REASON_CODE = 'CMP_OVERRIDE_ACTIVE';

export interface ComplianceDecisionCreateFacts {
  result: 'ALLOW' | 'DENY';
  reasonCode: string;
  /** ISO-8601 timestamp, or null when the request has none. */
  overrideWindowEndsAt: string | null;
  /** ISO-8601 evaluation time, so the decision is reproducible. */
  evaluatedAt: string;
}

const isOverride = (reasonCode: string): boolean => reasonCode === COMPLIANCE_OVERRIDE_REASON_CODE;

export const complianceDecisionCreateRules: PolicyRule<ComplianceDecisionCreateFacts>[] = [
  {
    id: 'compliance.deny_only_reason',
    reasonCode: R.denyOnlyReasonRequiresDeny,
    description: 'A failure or unavailability reason code can only record DENY.',
    evaluate: (f) =>
      !(COMPLIANCE_DENY_ONLY_REASON_CODES as readonly string[]).includes(f.reasonCode) ||
      f.result === 'DENY',
  },
  {
    id: 'compliance.override_requires_allow',
    reasonCode: R.overrideRequiresAllow,
    description: 'An override records ALLOW.',
    evaluate: (f) => !isOverride(f.reasonCode) || f.result === 'ALLOW',
  },
  {
    id: 'compliance.override_window_present',
    reasonCode: R.overrideWindowRequired,
    description: 'An override names the end of its window.',
    dependsOn: ['compliance.override_requires_allow'],
    evaluate: (f) => !isOverride(f.reasonCode) || Boolean(f.overrideWindowEndsAt),
  },
  {
    id: 'compliance.override_window_future',
    reasonCode: R.overrideWindowNotFuture,
    description: 'An override window ends after the evaluation time.',
    dependsOn: ['compliance.override_window_present'],
    evaluate: (f) =>
      !isOverride(f.reasonCode) ||
      Date.parse(f.overrideWindowEndsAt ?? '') > Date.parse(f.evaluatedAt),
  },
  {
    id: 'compliance.override_window_only_for_override',
    reasonCode: R.overrideWindowUnexpected,
    description: 'Only an override carries an override window.',
    evaluate: (f) => isOverride(f.reasonCode) || !f.overrideWindowEndsAt,
  },
];

// ---------------------------------------------------------------------------
// Gateway compliance: oracle progression block and resume
// Restates ComplianceService.blockOracleProgression / resumeOracleProgression.
// ---------------------------------------------------------------------------

export interface ComplianceDecisionFact {
  decisionId: string;
  tradeId: string;
  result: 'ALLOW' | 'DENY';
  reasonCode: string;
  overrideWindowEndsAt: string | null;
}

export interface ComplianceProgressionControlFacts {
  tradeId: string;
  /** `none` when the trade has no block record. */
  blockState: 'none' | 'blocked' | 'not_blocked' | 'resume_pending';
  /** The decision the operator named, or null when none was named. */
  requestedDecision: ComplianceDecisionFact | null;
  latestDecision: ComplianceDecisionFact | null;
  /** ISO-8601 evaluation time, so the decision is reproducible. */
  evaluatedAt: string;
}

const requestedDecisionBelongsToTrade: PolicyRule<ComplianceProgressionControlFacts> = {
  id: 'progression_control.decision_belongs_to_trade',
  reasonCode: R.decisionTradeMismatch,
  description: 'A named compliance decision belongs to the trade.',
  evaluate: (f) => f.requestedDecision === null || f.requestedDecision.tradeId === f.tradeId,
};

export const complianceProgressionBlockRules: PolicyRule<ComplianceProgressionControlFacts>[] = [
  {
    id: 'progression_control.not_already_blocked',
    reasonCode: R.progressionAlreadyBlocked,
    description: 'Oracle progression is not already blocked.',
    evaluate: (f) => f.blockState !== 'blocked',
  },
  { ...requestedDecisionBelongsToTrade, dependsOn: ['progression_control.not_already_blocked'] },
  {
    id: 'progression_control.decision_exists',
    reasonCode: R.decisionRequired,
    description: 'A compliance decision exists for the block.',
    dependsOn: ['progression_control.decision_belongs_to_trade'],
    evaluate: (f) => (f.requestedDecision ?? f.latestDecision) !== null,
  },
];

export const complianceProgressionResumeRules: PolicyRule<ComplianceProgressionControlFacts>[] = [
  {
    id: 'progression_control.currently_blocked',
    reasonCode: R.progressionNotBlocked,
    description: 'Oracle progression is blocked or awaiting resume.',
    evaluate: (f) => f.blockState !== 'none' && f.blockState !== 'not_blocked',
  },
  { ...requestedDecisionBelongsToTrade, dependsOn: ['progression_control.currently_blocked'] },
  {
    id: 'progression_control.latest_decision_exists',
    reasonCode: R.decisionRequired,
    description: 'The trade has a compliance decision.',
    dependsOn: ['progression_control.decision_belongs_to_trade'],
    evaluate: (f) => f.latestDecision !== null,
  },
  {
    id: 'progression_control.requested_decision_is_latest',
    reasonCode: R.decisionNotLatest,
    description: 'A named decision is the latest effective decision.',
    dependsOn: ['progression_control.latest_decision_exists'],
    evaluate: (f) =>
      f.requestedDecision === null ||
      f.requestedDecision.decisionId === f.latestDecision?.decisionId,
  },
  {
    id: 'progression_control.latest_decision_allows',
    reasonCode: R.decisionNotAllow,
    description: 'The latest effective decision is ALLOW.',
    dependsOn: ['progression_control.requested_decision_is_latest'],
    evaluate: (f) => f.latestDecision?.result === 'ALLOW',
  },
  {
    id: 'progression_control.override_window_open',
    reasonCode: R.overrideWindowExpired,
    description: 'An override decision is still inside its window.',
    dependsOn: ['progression_control.latest_decision_allows'],
    evaluate: ({ latestDecision: d, evaluatedAt }) =>
      d !== null &&
      (d.reasonCode !== COMPLIANCE_OVERRIDE_REASON_CODE ||
        (Boolean(d.overrideWindowEndsAt) &&
          Date.parse(d.overrideWindowEndsAt ?? '') > Date.parse(evaluatedAt))),
  },
];
