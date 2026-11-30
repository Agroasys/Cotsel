import { evaluatePolicy, policyBundleProblems } from '../src/policy/policyEngine';
import {
  COMPLIANCE_DENY_ONLY_REASON_CODES,
  ORACLE_TRIGGER_TYPES,
  SETTLEMENT_POLICY_BUNDLE_V1 as BUNDLE,
  SETTLEMENT_POLICY_COMMANDS as C,
  resolveSettlementPolicyBundle,
  type ComplianceDecisionFact,
  type ComplianceProgressionControlFacts,
  type GatewayOracleProgressionFacts,
  type OracleTriggerFacts,
} from '../src/policy/settlementPolicyV1';
import {
  AGROASYS_LAUNCH_TEMPLATE_V1,
  settlementTemplateHash,
} from '../src/settlement/settlementTemplate';

const ESCROW = '0x' + 'ab'.repeat(20);
const USDC = '0x' + 'cd'.repeat(20);
const RICARDIAN = '0x' + 'ef'.repeat(32);
const NOW = '2026-11-30T12:00:00.000Z';

const codes = (command: string, facts: object): string[] =>
  evaluatePolicy(BUNDLE, command, facts).reasonCodes;

describe('settlement policy bundle v1', () => {
  it('is well formed and bound to the launch template', () => {
    expect(policyBundleProblems(BUNDLE)).toEqual([]);
    const template = {
      templateId: AGROASYS_LAUNCH_TEMPLATE_V1.templateId,
      version: AGROASYS_LAUNCH_TEMPLATE_V1.version,
      hash: settlementTemplateHash(AGROASYS_LAUNCH_TEMPLATE_V1),
    };
    expect(BUNDLE.templates).toEqual([template]);
    expect(resolveSettlementPolicyBundle(template)).toBe(BUNDLE);
    expect(
      resolveSettlementPolicyBundle({
        ...template,
        hash: '0x' + template.hash.slice(2).toUpperCase(),
      }),
    ).toBe(BUNDLE);
    expect(resolveSettlementPolicyBundle({ ...template, version: 2 })).toBeNull();
    expect(resolveSettlementPolicyBundle({ ...template, hash: '0x' + '00'.repeat(32) })).toBeNull();
  });

  describe(C.gatewayOracleProgression, () => {
    const allowed = (): GatewayOracleProgressionFacts => ({
      handoff: {
        tradeId: '42',
        phase: 'initial_release_after_custody_and_documents',
        sourceApiKeyId: 'svc-platform',
        platformHandoffId: 'op-1',
        ricardianHash: RICARDIAN.toUpperCase().replace('0X', '0x'),
      },
      fundedBinding: {
        ownerServiceId: 'svc-platform',
        sourceOperationId: 'op-1',
        tradeId: '42',
        phase: 'initial_release_after_custody_and_documents',
        ricardianHash: RICARDIAN,
        chainId: '84532',
        escrowAddress: ESCROW,
        tokenAddress: USDC,
      },
      deployment: {
        chainId: '84532',
        escrowAddress: ESCROW.toUpperCase().replace('0X', '0x'),
        usdcAddress: USDC,
      },
      retainedRails: [],
    });

    it('allows a matching handoff on the current deployment', () => {
      expect(codes(C.gatewayOracleProgression, allowed())).toEqual([]);
    });

    it('denies a non-numeric trade id', () => {
      const f = allowed();
      f.handoff.tradeId = 'trade-42';
      f.fundedBinding!.tradeId = 'trade-42';
      expect(codes(C.gatewayOracleProgression, f)).toEqual(['POL_TRADE_ID_NOT_ONCHAIN']);
    });

    it('denies a missing funded binding and skips the rules that need it', () => {
      const decision = evaluatePolicy(BUNDLE, C.gatewayOracleProgression, {
        ...allowed(),
        fundedBinding: null,
      });
      expect(decision.reasonCodes).toEqual(['POL_FUNDED_BINDING_REQUIRED']);
      expect(decision.skippedRules).toEqual([
        'progression.funded_binding_matches_handoff',
        'progression.rail_approved',
      ]);
    });

    it.each([
      ['ownerServiceId', 'svc-other'],
      ['sourceOperationId', 'op-2'],
      ['tradeId', '43'],
      ['phase', 'inspection_available_standard'],
      ['ricardianHash', '0x' + '11'.repeat(32)],
    ])('denies a funded binding whose %s differs from the handoff', (field, value) => {
      const f = allowed();
      (f.fundedBinding as Record<string, string>)[field] = value;
      expect(codes(C.gatewayOracleProgression, f)).toEqual(['POL_FUNDED_BINDING_MISMATCH']);
    });

    it('treats a handoff without a Ricardian hash as a mismatch', () => {
      const f = allowed();
      f.handoff.ricardianHash = null;
      expect(codes(C.gatewayOracleProgression, f)).toEqual(['POL_FUNDED_BINDING_MISMATCH']);
    });

    it.each([
      ['final_release_after_notice_deadline', ['POL_DEADLINE_RELEASE_BLOCKED']],
      ['final_release_after_inspection_acceptance', ['POL_BUYER_ACCEPTANCE_REQUIRED']],
      ['dispute_resolution', ['POL_PHASE_NOT_ORACLE_EXECUTABLE']],
      ['inspection_available_standard', []],
      ['inspection_available_packaged_local', []],
    ])('phase %s yields %j', (phase, expected) => {
      const f = allowed();
      f.handoff.phase = phase;
      f.fundedBinding!.phase = phase;
      expect(codes(C.gatewayOracleProgression, f)).toEqual(expected);
    });

    it('allows an approved retained rail with an oracle executor, and nothing else', () => {
      const f = allowed();
      f.fundedBinding!.chainId = '8453';
      expect(codes(C.gatewayOracleProgression, f)).toEqual(['POL_RAIL_NOT_APPROVED']);
      const rail = {
        chainId: '8453',
        escrowAddress: ESCROW,
        usdcAddress: USDC,
        executionOracleConfigured: true,
      };
      expect(codes(C.gatewayOracleProgression, { ...f, retainedRails: [rail] })).toEqual([]);
      expect(
        codes(C.gatewayOracleProgression, {
          ...f,
          retainedRails: [{ ...rail, executionOracleConfigured: false }],
        }),
      ).toEqual(['POL_RAIL_NOT_APPROVED']);
      expect(codes(C.gatewayOracleProgression, { ...f, deployment: null })).toEqual([
        'POL_RAIL_NOT_APPROVED',
      ]);
    });

    it('reports failures in the order the gateway checks them', () => {
      const f = allowed();
      f.handoff.tradeId = 'x';
      f.handoff.phase = 'final_release_after_inspection_acceptance';
      expect(codes(C.gatewayOracleProgression, f)).toEqual([
        'POL_TRADE_ID_NOT_ONCHAIN',
        'POL_FUNDED_BINDING_MISMATCH',
        'POL_BUYER_ACCEPTANCE_REQUIRED',
      ]);
    });
  });

  describe(C.oracleTrigger, () => {
    const allowed = (): OracleTriggerFacts => ({
      tradeId: '7',
      triggerType: 'RELEASE_STAGE_1',
      trade: { status: 0, arrivalRecorded: false },
      tradePaused: false,
      containment: { state: 'clear' },
    });
    const required: Record<string, number> = {
      RELEASE_STAGE_1: 0,
      CONFIRM_ARRIVAL: 1,
      CONFIRM_INSPECTION_AVAILABLE_STANDARD: 1,
      CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL: 1,
      FINALIZE_AFTER_INSPECTION_ACCEPTANCE: 2,
      FINALIZE_TRADE: 2,
    };

    it.each(
      ORACLE_TRIGGER_TYPES.flatMap((type) => [0, 1, 2, 3, 4].map((status) => [type, status])),
    )('%s with trade status %i', (triggerType, status) => {
      const expected = status === required[triggerType] ? [] : ['POL_TRADE_STATE_INVALID'];
      expect(
        codes(C.oracleTrigger, {
          ...allowed(),
          triggerType,
          trade: { status, arrivalRecorded: true },
        }),
      ).toEqual(expected);
    });

    it('requires a recorded arrival only for finalization', () => {
      const f = { ...allowed(), trade: { status: 2, arrivalRecorded: false } };
      expect(codes(C.oracleTrigger, { ...f, triggerType: 'FINALIZE_TRADE' })).toEqual([
        'POL_ARRIVAL_NOT_RECORDED',
      ]);
      expect(
        codes(C.oracleTrigger, { ...f, triggerType: 'FINALIZE_AFTER_INSPECTION_ACCEPTANCE' }),
      ).toEqual(['POL_ARRIVAL_NOT_RECORDED']);
      expect(
        codes(C.oracleTrigger, {
          ...f,
          triggerType: 'CONFIRM_ARRIVAL',
          trade: { status: 1, arrivalRecorded: false },
        }),
      ).toEqual([]);
    });

    it('denies an invalid trade id and an unknown trigger type', () => {
      expect(codes(C.oracleTrigger, { ...allowed(), tradeId: '7a' })).toEqual([
        'POL_TRADE_ID_NOT_ONCHAIN',
      ]);
      const unknown = evaluatePolicy(BUNDLE, C.oracleTrigger, {
        ...allowed(),
        triggerType: 'REFUND',
      });
      expect(unknown.reasonCodes).toEqual(['POL_TRIGGER_TYPE_UNKNOWN']);
      expect(unknown.skippedRules).toEqual(['trigger.trade_state', 'trigger.arrival_recorded']);
    });

    it('denies a paused, contained or unreadable-containment trade', () => {
      expect(codes(C.oracleTrigger, { ...allowed(), tradePaused: true })).toEqual([
        'POL_TRADE_PAUSED',
      ]);
      expect(
        codes(C.oracleTrigger, {
          ...allowed(),
          containment: {
            state: 'contained',
            incidentReference: 'INC-1',
            containmentState: 'CONTAINED',
          },
        }),
      ).toEqual(['POL_TRADE_CONTAINED']);
      expect(codes(C.oracleTrigger, { ...allowed(), containment: { state: 'unknown' } })).toEqual([
        'POL_CONTAINMENT_UNKNOWN',
      ]);
    });

    it('reports a wrong state before a pause, as the oracle does', () => {
      expect(
        codes(C.oracleTrigger, {
          ...allowed(),
          trade: { status: 1, arrivalRecorded: false },
          tradePaused: true,
        }),
      ).toEqual(['POL_TRADE_STATE_INVALID', 'POL_TRADE_PAUSED']);
    });
  });

  describe(C.complianceDecisionCreate, () => {
    const later = '2026-12-01T00:00:00.000Z';
    const f = (
      result: 'ALLOW' | 'DENY',
      reasonCode: string,
      overrideWindowEndsAt: string | null = null,
    ) => ({
      result,
      reasonCode,
      overrideWindowEndsAt,
      evaluatedAt: NOW,
    });

    it.each(COMPLIANCE_DENY_ONLY_REASON_CODES.map((code) => [code]))(
      '%s can only record DENY',
      (code) => {
        expect(codes(C.complianceDecisionCreate, f('DENY', code))).toEqual([]);
        expect(codes(C.complianceDecisionCreate, f('ALLOW', code))).toEqual([
          'POL_COMPLIANCE_DENY_ONLY_REASON',
        ]);
      },
    );

    it('requires an override to be ALLOW with a future window', () => {
      expect(codes(C.complianceDecisionCreate, f('ALLOW', 'CMP_OVERRIDE_ACTIVE', later))).toEqual(
        [],
      );
      expect(codes(C.complianceDecisionCreate, f('DENY', 'CMP_OVERRIDE_ACTIVE', later))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_REQUIRES_ALLOW',
      ]);
      expect(codes(C.complianceDecisionCreate, f('ALLOW', 'CMP_OVERRIDE_ACTIVE'))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_WINDOW_REQUIRED',
      ]);
      expect(codes(C.complianceDecisionCreate, f('ALLOW', 'CMP_OVERRIDE_ACTIVE', NOW))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_WINDOW_NOT_FUTURE',
      ]);
    });

    it('rejects a window on a decision that is not an override', () => {
      expect(codes(C.complianceDecisionCreate, f('ALLOW', 'CMP_KYB_PASSED', later))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_WINDOW_UNEXPECTED',
      ]);
      expect(codes(C.complianceDecisionCreate, f('ALLOW', 'CMP_KYB_PASSED'))).toEqual([]);
    });
  });

  describe('compliance oracle progression controls', () => {
    const decision = (over: Partial<ComplianceDecisionFact> = {}): ComplianceDecisionFact => ({
      decisionId: 'd-2',
      tradeId: 'T-1',
      result: 'ALLOW',
      reasonCode: 'CMP_KYB_PASSED',
      overrideWindowEndsAt: null,
      ...over,
    });
    const facts = (
      over: Partial<ComplianceProgressionControlFacts> = {},
    ): ComplianceProgressionControlFacts => ({
      tradeId: 'T-1',
      blockState: 'none',
      requestedDecision: null,
      latestDecision: decision(),
      evaluatedAt: NOW,
      ...over,
    });

    it('block: refuses a second block and requires a decision of the same trade', () => {
      expect(codes(C.complianceProgressionBlock, facts())).toEqual([]);
      expect(codes(C.complianceProgressionBlock, facts({ blockState: 'not_blocked' }))).toEqual([]);
      expect(codes(C.complianceProgressionBlock, facts({ blockState: 'resume_pending' }))).toEqual(
        [],
      );
      expect(codes(C.complianceProgressionBlock, facts({ blockState: 'blocked' }))).toEqual([
        'POL_PROGRESSION_ALREADY_BLOCKED',
      ]);
      expect(codes(C.complianceProgressionBlock, facts({ latestDecision: null }))).toEqual([
        'POL_COMPLIANCE_DECISION_REQUIRED',
      ]);
      expect(
        codes(
          C.complianceProgressionBlock,
          facts({ latestDecision: null, requestedDecision: decision() }),
        ),
      ).toEqual([]);
      expect(
        codes(
          C.complianceProgressionBlock,
          facts({ requestedDecision: decision({ tradeId: 'T-2' }) }),
        ),
      ).toEqual(['POL_COMPLIANCE_DECISION_TRADE_MISMATCH']);
    });

    it('resume: requires an active block and the latest decision to be an open ALLOW', () => {
      const blocked = (over: Partial<ComplianceProgressionControlFacts> = {}) =>
        facts({ blockState: 'blocked', ...over });
      expect(codes(C.complianceProgressionResume, blocked())).toEqual([]);
      expect(codes(C.complianceProgressionResume, facts({ blockState: 'resume_pending' }))).toEqual(
        [],
      );
      expect(codes(C.complianceProgressionResume, facts())).toEqual([
        'POL_PROGRESSION_NOT_BLOCKED',
      ]);
      expect(codes(C.complianceProgressionResume, facts({ blockState: 'not_blocked' }))).toEqual([
        'POL_PROGRESSION_NOT_BLOCKED',
      ]);
      expect(
        codes(
          C.complianceProgressionResume,
          blocked({ requestedDecision: decision({ tradeId: 'T-9' }) }),
        ),
      ).toEqual(['POL_COMPLIANCE_DECISION_TRADE_MISMATCH']);
      expect(codes(C.complianceProgressionResume, blocked({ latestDecision: null }))).toEqual([
        'POL_COMPLIANCE_DECISION_REQUIRED',
      ]);
      expect(
        codes(
          C.complianceProgressionResume,
          blocked({ requestedDecision: decision({ decisionId: 'd-1' }) }),
        ),
      ).toEqual(['POL_COMPLIANCE_DECISION_NOT_LATEST']);
      expect(
        codes(
          C.complianceProgressionResume,
          blocked({ latestDecision: decision({ result: 'DENY' }) }),
        ),
      ).toEqual(['POL_COMPLIANCE_DECISION_NOT_ALLOW']);
    });

    it('resume: an override decision must still be inside its window', () => {
      const override = (overrideWindowEndsAt: string | null) =>
        facts({
          blockState: 'blocked',
          latestDecision: decision({ reasonCode: 'CMP_OVERRIDE_ACTIVE', overrideWindowEndsAt }),
        });
      expect(codes(C.complianceProgressionResume, override('2026-12-01T00:00:00.000Z'))).toEqual(
        [],
      );
      expect(codes(C.complianceProgressionResume, override(NOW))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_EXPIRED',
      ]);
      expect(codes(C.complianceProgressionResume, override(null))).toEqual([
        'POL_COMPLIANCE_OVERRIDE_EXPIRED',
      ]);
    });
  });
});
