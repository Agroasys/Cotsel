/**
 * SPDX-License-Identifier: Apache-2.0
 */
/** Command names and reason codes of the settlement policy bundle (#941). */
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
