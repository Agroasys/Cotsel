/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Settlement progression rules of policy bundle v1 (#941): the gateway's
 * oracle-progression route and the oracle's trigger gate. Each rule restates
 * an existing check, with the same outcome, in the same order.
 */
import type { PolicyRule } from './policyEngine';
import { SETTLEMENT_POLICY_REASON_CODES as R } from './settlementPolicyCodes';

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

export const gatewayOracleProgressionRules: PolicyRule<GatewayOracleProgressionFacts>[] = [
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

export const oracleTriggerRules: PolicyRule<OracleTriggerFacts>[] = [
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
