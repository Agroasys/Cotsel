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
import { SETTLEMENT_POLICY_COMMANDS } from './settlementPolicyCodes';
import {
  gatewayOracleProgressionRules,
  oracleTriggerRules,
  type GatewayOracleProgressionFacts,
  type OracleTriggerFacts,
} from './settlementProgressionRules';
import {
  complianceDecisionCreateRules,
  complianceProgressionBlockRules,
  complianceProgressionResumeRules,
  type ComplianceDecisionCreateFacts,
  type ComplianceProgressionControlFacts,
} from './complianceControlRules';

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
