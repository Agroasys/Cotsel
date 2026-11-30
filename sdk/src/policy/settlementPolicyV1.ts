/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Settlement policy bundle v1 (#941).
 *
 * Each rule restates a check that already exists in the gateway or the oracle,
 * with the same outcome, in the same order. The inventory in
 * docs/architecture/policy-engine.md maps every rule to the code it restates.
 * Rules carry reason codes, not messages: callers map a reason code to the
 * response they already return.
 */
import {
  AGROASYS_LAUNCH_TEMPLATE_V1,
  settlementTemplateHash,
} from '../settlement/settlementTemplate';
import type { PolicyBundle, PolicyCommandDefinition, PolicyRule } from './policyEngine';

export const SETTLEMENT_POLICY_COMMANDS = Object.freeze({
  gatewayOracleProgression: 'settlement.oracle_progression.execute',
  oracleTrigger: 'oracle.trigger.execute',
  complianceDecisionCreate: 'compliance.decision.create',
  complianceProgressionBlock: 'compliance.oracle_progression.block',
  complianceProgressionResume: 'compliance.oracle_progression.resume',
});

export const SETTLEMENT_POLICY_REASON_CODES = Object.freeze({
  tradeIdNotOnChain: 'POL_TRADE_ID_NOT_ONCHAIN',
  fundedBindingRequired: 'POL_FUNDED_BINDING_REQUIRED',
  fundedBindingMismatch: 'POL_FUNDED_BINDING_MISMATCH',
  deadlineReleaseBlocked: 'POL_DEADLINE_RELEASE_BLOCKED',
  buyerAcceptanceRequired: 'POL_BUYER_ACCEPTANCE_REQUIRED',
  phaseNotOracleExecutable: 'POL_PHASE_NOT_ORACLE_EXECUTABLE',
  railNotApproved: 'POL_RAIL_NOT_APPROVED',
  triggerTypeUnknown: 'POL_TRIGGER_TYPE_UNKNOWN',
  tradeStateInvalid: 'POL_TRADE_STATE_INVALID',
  arrivalNotRecorded: 'POL_ARRIVAL_NOT_RECORDED',
  tradePaused: 'POL_TRADE_PAUSED',
  tradeContained: 'POL_TRADE_CONTAINED',
  containmentUnknown: 'POL_CONTAINMENT_UNKNOWN',
  denyOnlyReasonRequiresDeny: 'POL_COMPLIANCE_DENY_ONLY_REASON',
  overrideRequiresAllow: 'POL_COMPLIANCE_OVERRIDE_REQUIRES_ALLOW',
  overrideWindowRequired: 'POL_COMPLIANCE_OVERRIDE_WINDOW_REQUIRED',
  overrideWindowNotFuture: 'POL_COMPLIANCE_OVERRIDE_WINDOW_NOT_FUTURE',
  overrideWindowUnexpected: 'POL_COMPLIANCE_OVERRIDE_WINDOW_UNEXPECTED',
  progressionAlreadyBlocked: 'POL_PROGRESSION_ALREADY_BLOCKED',
  progressionNotBlocked: 'POL_PROGRESSION_NOT_BLOCKED',
  decisionTradeMismatch: 'POL_COMPLIANCE_DECISION_TRADE_MISMATCH',
  decisionRequired: 'POL_COMPLIANCE_DECISION_REQUIRED',
  decisionNotLatest: 'POL_COMPLIANCE_DECISION_NOT_LATEST',
  decisionNotAllow: 'POL_COMPLIANCE_DECISION_NOT_ALLOW',
  overrideWindowExpired: 'POL_COMPLIANCE_OVERRIDE_EXPIRED',
});

const R = SETTLEMENT_POLICY_REASON_CODES;

// ---------------------------------------------------------------------------
// Gateway: settlement.oracle_progression.execute
// Restates OracleSettlementProgressionService.executeHandoff.
// ---------------------------------------------------------------------------

/** Handoff phases the gateway forwards to an oracle route. */
export const ORACLE_EXECUTABLE_SETTLEMENT_PHASES = Object.freeze([
  'initial_release_after_custody_and_documents',
  'inspection_available_standard',
  'inspection_available_packaged_local',
  'final_release_after_notice_deadline',
] as const);

export interface GatewayOracleProgressionFacts {
  handoff: {
    tradeId: string;
    phase: string;
    sourceApiKeyId: string | null;
    platformHandoffId: string;
    ricardianHash: string | null;
  };
  /** The parsed immutable funded binding, or null when it is absent or does not parse. */
  fundedBinding: {
    ownerServiceId: string;
    sourceOperationId: string;
    tradeId: string;
    phase: string;
    ricardianHash: string;
    chainId: string;
    escrowAddress: string;
    tokenAddress: string;
  } | null;
  /** The gateway's current settlement deployment, or null when none is configured. */
  deployment: { chainId: string; escrowAddress: string; usdcAddress: string } | null;
  retainedRails: readonly {
    chainId: string;
    escrowAddress: string;
    usdcAddress: string;
    executionOracleConfigured: boolean;
  }[];
}

const gatewayOracleProgressionRules: PolicyRule<GatewayOracleProgressionFacts>[] = [
  {
    id: 'progression.trade_id_onchain',
    reasonCode: R.tradeIdNotOnChain,
    description: 'The handoff names a numeric on-chain trade identifier.',
    evaluate: (f) => /^\d+$/.test(f.handoff.tradeId),
  },
  {
    id: 'progression.funded_binding_present',
    reasonCode: R.fundedBindingRequired,
    description: 'The handoff carries its original funded progression binding.',
    evaluate: (f) => f.fundedBinding !== null,
  },
  {
    id: 'progression.funded_binding_matches_handoff',
    reasonCode: R.fundedBindingMismatch,
    description: 'The stored handoff equals its immutable funded binding.',
    dependsOn: ['progression.funded_binding_present'],
    evaluate: ({ fundedBinding: b, handoff: h }) =>
      b !== null &&
      b.ownerServiceId === h.sourceApiKeyId &&
      b.sourceOperationId === h.platformHandoffId &&
      b.tradeId === h.tradeId &&
      b.phase === h.phase &&
      b.ricardianHash === h.ricardianHash?.toLowerCase(),
  },
  {
    id: 'progression.phase_not_deadline_release',
    reasonCode: R.deadlineReleaseBlocked,
    description:
      'Deadline release stays blocked until dispute protection and independent acceptance are approved.',
    evaluate: (f) => f.handoff.phase !== 'final_release_after_notice_deadline',
  },
  {
    id: 'progression.phase_not_acceptance_finalization',
    reasonCode: R.buyerAcceptanceRequired,
    description: 'Finalization after inspection acceptance requires the buyer, not the oracle.',
    evaluate: (f) => f.handoff.phase !== 'final_release_after_inspection_acceptance',
  },
  {
    id: 'progression.phase_oracle_executable',
    reasonCode: R.phaseNotOracleExecutable,
    description: 'The phase has an oracle progression route.',
    dependsOn: [
      'progression.phase_not_deadline_release',
      'progression.phase_not_acceptance_finalization',
    ],
    evaluate: (f) =>
      (ORACLE_EXECUTABLE_SETTLEMENT_PHASES as readonly string[]).includes(f.handoff.phase),
  },
  {
    id: 'progression.rail_approved',
    reasonCode: R.railNotApproved,
    description:
      'The funded deployment is the current deployment or an approved retained rail with an oracle executor.',
    dependsOn: ['progression.funded_binding_present', 'progression.phase_oracle_executable'],
    evaluate: ({ fundedBinding: b, deployment: d, retainedRails }) => {
      if (b === null) return false;
      if (
        d !== null &&
        d.chainId === b.chainId &&
        d.escrowAddress.toLowerCase() === b.escrowAddress &&
        d.usdcAddress.toLowerCase() === b.tokenAddress
      )
        return true;
      return retainedRails.some(
        (rail) =>
          rail.chainId === b.chainId &&
          rail.escrowAddress === b.escrowAddress &&
          rail.usdcAddress === b.tokenAddress &&
          rail.executionOracleConfigured,
      );
    },
  },
];

// ---------------------------------------------------------------------------
// Oracle: oracle.trigger.execute
// Restates StateValidator and TriggerManager.assertTradeMayProgress.
// ---------------------------------------------------------------------------

export const ORACLE_TRIGGER_TYPES = Object.freeze([
  'RELEASE_STAGE_1',
  'CONFIRM_ARRIVAL',
  'CONFIRM_INSPECTION_AVAILABLE_STANDARD',
  'CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL',
  'FINALIZE_AFTER_INSPECTION_ACCEPTANCE',
  'FINALIZE_TRADE',
] as const);

/** On-chain `TradeStatus` values (sdk/src/types/trade.ts). */
const TRADE_STATUS = { LOCKED: 0, IN_TRANSIT: 1, ARRIVAL_CONFIRMED: 2 } as const;

const REQUIRED_TRADE_STATUS: Readonly<Record<(typeof ORACLE_TRIGGER_TYPES)[number], number>> =
  Object.freeze({
    RELEASE_STAGE_1: TRADE_STATUS.LOCKED,
    CONFIRM_ARRIVAL: TRADE_STATUS.IN_TRANSIT,
    CONFIRM_INSPECTION_AVAILABLE_STANDARD: TRADE_STATUS.IN_TRANSIT,
    CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL: TRADE_STATUS.IN_TRANSIT,
    FINALIZE_AFTER_INSPECTION_ACCEPTANCE: TRADE_STATUS.ARRIVAL_CONFIRMED,
    FINALIZE_TRADE: TRADE_STATUS.ARRIVAL_CONFIRMED,
  });

const FINALIZE_TRIGGER_TYPES: readonly string[] = [
  'FINALIZE_AFTER_INSPECTION_ACCEPTANCE',
  'FINALIZE_TRADE',
];

export type OracleContainmentFact =
  | { state: 'clear' }
  | { state: 'contained'; incidentReference: string; containmentState: string }
  /** The containment table could not be read: not known to be clear. */
  | { state: 'unknown' };

export interface OracleTriggerFacts {
  tradeId: string;
  triggerType: string;
  /** The trade as read from the escrow. */
  trade: { status: number; arrivalRecorded: boolean };
  tradePaused: boolean;
  containment: OracleContainmentFact;
}

const isKnownTrigger = (type: string): type is (typeof ORACLE_TRIGGER_TYPES)[number] =>
  (ORACLE_TRIGGER_TYPES as readonly string[]).includes(type);

const oracleTriggerRules: PolicyRule<OracleTriggerFacts>[] = [
  {
    id: 'trigger.trade_id_format',
    reasonCode: R.tradeIdNotOnChain,
    description: 'The trade identifier is a decimal on-chain identifier.',
    evaluate: (f) => /^\d+$/.test(f.tradeId),
  },
  {
    id: 'trigger.type_known',
    reasonCode: R.triggerTypeUnknown,
    description: 'The trigger type is one the oracle supports.',
    evaluate: (f) => isKnownTrigger(f.triggerType),
  },
  {
    id: 'trigger.trade_state',
    reasonCode: R.tradeStateInvalid,
    description: 'The trade is in the escrow state the trigger requires.',
    dependsOn: ['trigger.type_known'],
    evaluate: (f) =>
      isKnownTrigger(f.triggerType) && f.trade.status === REQUIRED_TRADE_STATUS[f.triggerType],
  },
  {
    id: 'trigger.arrival_recorded',
    reasonCode: R.arrivalNotRecorded,
    description: 'Finalization requires a recorded arrival timestamp.',
    dependsOn: ['trigger.trade_state'],
    evaluate: (f) => !FINALIZE_TRIGGER_TYPES.includes(f.triggerType) || f.trade.arrivalRecorded,
  },
  {
    id: 'trigger.trade_not_paused',
    reasonCode: R.tradePaused,
    description: 'The escrow has not paused the trade.',
    evaluate: (f) => !f.tradePaused,
  },
  {
    id: 'trigger.containment_known',
    reasonCode: R.containmentUnknown,
    description: 'The reconciliation containment state could be read.',
    evaluate: (f) => f.containment.state !== 'unknown',
  },
  {
    id: 'trigger.not_contained',
    reasonCode: R.tradeContained,
    description: 'Reconciliation has not contained the trade.',
    dependsOn: ['trigger.containment_known'],
    evaluate: (f) => f.containment.state === 'clear',
  },
];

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

const complianceDecisionCreateRules: PolicyRule<ComplianceDecisionCreateFacts>[] = [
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

const complianceProgressionBlockRules: PolicyRule<ComplianceProgressionControlFacts>[] = [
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

const complianceProgressionResumeRules: PolicyRule<ComplianceProgressionControlFacts>[] = [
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

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

function command<F>(
  name: string,
  requiredFacts: readonly (keyof F & string)[],
  rules: PolicyRule<F>[],
): PolicyCommandDefinition<F> {
  return Object.freeze({
    command: name,
    requiredFacts: Object.freeze([...requiredFacts]),
    rules: Object.freeze(rules.map((rule) => Object.freeze(rule))),
  });
}

const C = SETTLEMENT_POLICY_COMMANDS;

export const SETTLEMENT_POLICY_BUNDLE_V1: PolicyBundle = Object.freeze({
  bundleId: 'cotsel.settlement-policy',
  version: 1,
  templates: Object.freeze([
    Object.freeze({
      templateId: AGROASYS_LAUNCH_TEMPLATE_V1.templateId,
      version: AGROASYS_LAUNCH_TEMPLATE_V1.version,
      hash: settlementTemplateHash(AGROASYS_LAUNCH_TEMPLATE_V1),
    }),
  ]),
  commands: Object.freeze({
    [C.gatewayOracleProgression]: command<GatewayOracleProgressionFacts>(
      C.gatewayOracleProgression,
      ['handoff', 'fundedBinding', 'deployment', 'retainedRails'],
      gatewayOracleProgressionRules,
    ),
    [C.oracleTrigger]: command<OracleTriggerFacts>(
      C.oracleTrigger,
      ['tradeId', 'triggerType', 'trade', 'tradePaused', 'containment'],
      oracleTriggerRules,
    ),
    [C.complianceDecisionCreate]: command<ComplianceDecisionCreateFacts>(
      C.complianceDecisionCreate,
      ['result', 'reasonCode', 'overrideWindowEndsAt', 'evaluatedAt'],
      complianceDecisionCreateRules,
    ),
    [C.complianceProgressionBlock]: command<ComplianceProgressionControlFacts>(
      C.complianceProgressionBlock,
      ['tradeId', 'blockState', 'requestedDecision', 'latestDecision', 'evaluatedAt'],
      complianceProgressionBlockRules,
    ),
    [C.complianceProgressionResume]: command<ComplianceProgressionControlFacts>(
      C.complianceProgressionResume,
      ['tradeId', 'blockState', 'requestedDecision', 'latestDecision', 'evaluatedAt'],
      complianceProgressionResumeRules,
    ),
  }),
});

/**
 * The bundle that governs a settlement template, or null when no bundle is
 * bound to it. A caller that receives null must deny.
 */
export function resolveSettlementPolicyBundle(template: {
  templateId: string;
  version: number;
  hash: string;
}): PolicyBundle | null {
  const bound = SETTLEMENT_POLICY_BUNDLE_V1.templates.some(
    (t) =>
      t.templateId === template.templateId &&
      t.version === template.version &&
      t.hash === template.hash.toLowerCase(),
  );
  return bound ? SETTLEMENT_POLICY_BUNDLE_V1 : null;
}
