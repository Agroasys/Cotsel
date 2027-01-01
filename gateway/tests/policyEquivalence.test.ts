/**
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * #941 equivalence corpus. Each case runs the existing gateway check and the
 * settlement policy bundle on the same input, and requires the same outcome:
 * both allow, or both deny with the policy's first reason code naming the
 * error the gateway raised. Nothing here changes runtime behaviour.
 */
import {
  COMPLIANCE_DENY_ONLY_REASON_CODES,
  FUNDED_SETTLEMENT_PHASES,
  SETTLEMENT_POLICY_BUNDLE_V1,
  SETTLEMENT_POLICY_COMMANDS as C,
  evaluatePolicy,
  parseSettlementFundedBinding,
  type ComplianceDecisionFact,
  type ComplianceProgressionControlFacts,
  type GatewayOracleProgressionFacts,
} from '@agroasys/sdk';
import { createInMemoryAuditLogStore } from '../src/core/auditLogStore';
import {
  createInMemoryComplianceStore,
  type ComplianceDecisionRecord,
  type ComplianceStore,
  type OracleProgressionBlockRecord,
} from '../src/core/complianceStore';
import {
  ComplianceService,
  validateComplianceDecisionCreateRequest,
} from '../src/core/complianceService';
import { createPassthroughComplianceWriteStore } from '../src/core/complianceWriteStore';
import { OracleSettlementProgressionService } from '../src/core/oracleSettlementProgressionService';
import type { DownstreamServiceOrchestrator } from '../src/core/serviceOrchestrator';
import type { SettlementService } from '../src/core/settlementService';
import type { SettlementHandoffRecord, SettlementStore } from '../src/core/settlementStore';
import type { GatewayPrincipal } from '../src/middleware/auth';
import { fundedBindingFixture } from './helpers/settlementExecutionBindingFixtures';

/** The message fragment of the error each reason code stands for today. */
const GATEWAY_ERROR_BY_REASON: Record<string, string> = {
  POL_TRADE_ID_NOT_ONCHAIN: 'not bound to a numeric on-chain trade identifier',
  POL_FUNDED_BINDING_REQUIRED: 'Original funded progression binding is required',
  POL_FUNDED_BINDING_MISMATCH: 'differs from its immutable funded binding',
  POL_DEADLINE_RELEASE_BLOCKED: 'settlement_activation_blocked',
  POL_BUYER_ACCEPTANCE_REQUIRED: 'Buyer-signed inspection acceptance is required',
  POL_PHASE_NOT_ORACLE_EXECUTABLE: 'does not support automatic oracle progression',
  POL_RAIL_NOT_APPROVED: 'no approved retained Oracle executor',
  POL_COMPLIANCE_DENY_ONLY_REASON: 'requires result=DENY',
  POL_COMPLIANCE_OVERRIDE_REQUIRES_ALLOW: 'CMP_OVERRIDE_ACTIVE requires result=ALLOW',
  POL_COMPLIANCE_OVERRIDE_WINDOW_REQUIRED: 'overrideWindowEndsAt is required',
  POL_COMPLIANCE_OVERRIDE_WINDOW_NOT_FUTURE: 'overrideWindowEndsAt must be in the future',
  POL_COMPLIANCE_OVERRIDE_WINDOW_UNEXPECTED: 'overrideWindowEndsAt is allowed only',
  POL_PROGRESSION_ALREADY_BLOCKED: 'already blocked',
  POL_PROGRESSION_NOT_BLOCKED: 'not currently blocked',
  POL_COMPLIANCE_DECISION_TRADE_MISMATCH: 'does not belong to the requested trade',
  POL_COMPLIANCE_DECISION_REQUIRED: 'compliance decision',
  POL_COMPLIANCE_DECISION_NOT_LATEST: 'latest effective compliance decision must be used',
  POL_COMPLIANCE_DECISION_NOT_ALLOW: 'must be ALLOW before resuming',
  POL_COMPLIANCE_OVERRIDE_EXPIRED: 'override window has expired',
};

type Outcome = { outcome: 'allow' } | { outcome: 'deny'; message: string };

async function existing(run: () => unknown): Promise<Outcome> {
  try {
    await run();
    return { outcome: 'allow' };
  } catch (error) {
    return { outcome: 'deny', message: (error as Error).message };
  }
}

function expectEquivalent(old: Outcome, command: string, facts: object): void {
  const decision = evaluatePolicy(SETTLEMENT_POLICY_BUNDLE_V1, command, facts);
  expect(decision.outcome).toBe(old.outcome);
  if (old.outcome === 'deny') {
    expect(decision.reasonCodes.length).toBeGreaterThan(0);
    expect(old.message).toContain(GATEWAY_ERROR_BY_REASON[decision.reasonCodes[0]]);
  }
}

describe('policy equivalence: settlement.oracle_progression.execute', () => {
  const current = {
    chainId: 31337,
    escrowAddress: `0x${'1'.repeat(40)}`,
    usdcAddress: `0x${'2'.repeat(40)}`,
  };
  const retained = {
    chainId: 8453,
    escrowAddress: `0x${'1'.repeat(40)}`,
    usdcAddress: `0x${'2'.repeat(40)}`,
    executionOracleBaseUrl: 'https://oracle-retained.example',
  };
  type Deployment = {
    chainId: number;
    escrowAddress: string;
    usdcAddress: string;
    retainedSettlementRails?: (typeof retained)[];
  };
  const deployments: Record<string, Deployment | undefined> = {
    current,
    none: undefined,
    other: { ...current, chainId: 8453 },
    retained: { ...current, chainId: 1, retainedSettlementRails: [retained] },
    retainedWithoutOracle: {
      ...current,
      chainId: 1,
      retainedSettlementRails: [{ ...retained, executionOracleBaseUrl: '' }],
    },
  };
  const bindingVariants: Record<string, (phase: string) => unknown> = {
    valid: (phase) => fundedBindingFixture(phase),
    absent: () => null,
    malformed: (phase) => ({ ...fundedBindingFixture(phase), scopeVersion: 'other' }),
    otherOwner: (phase) => ({ ...fundedBindingFixture(phase), ownerServiceId: 'platform-other' }),
    retainedChain: (phase) => ({ ...fundedBindingFixture(phase), chainId: '8453' }),
  };
  const phases = [...FUNDED_SETTLEMENT_PHASES];
  const tradeIds = ['9001', 'trade-9001'];
  const ricardianHashes = [
    `0x${'5'.repeat(64)}`,
    `0x${'5'.repeat(64)}`.toUpperCase().replace('0X', '0x'),
    null,
  ];

  const cases = phases.flatMap((phase) =>
    Object.keys(bindingVariants).flatMap((binding) =>
      Object.keys(deployments).flatMap((deployment) =>
        tradeIds.flatMap((tradeId) =>
          ricardianHashes.map((ricardianHash) => ({
            phase,
            binding,
            deployment,
            tradeId,
            ricardianHash,
          })),
        ),
      ),
    ),
  );

  function factsFor(
    record: SettlementHandoffRecord,
    deployment?: Deployment,
  ): GatewayOracleProgressionFacts {
    let fundedBinding: GatewayOracleProgressionFacts['fundedBinding'] = null;
    try {
      fundedBinding = parseSettlementFundedBinding(record.executionBinding);
    } catch {
      fundedBinding = null;
    }
    return {
      handoff: {
        tradeId: record.tradeId,
        phase: record.phase,
        sourceApiKeyId: record.sourceApiKeyId ?? null,
        platformHandoffId: record.platformHandoffId,
        ricardianHash: record.ricardianHash ?? null,
      },
      fundedBinding,
      deployment: deployment
        ? {
            chainId: String(deployment.chainId),
            escrowAddress: deployment.escrowAddress,
            usdcAddress: deployment.usdcAddress,
          }
        : null,
      retainedRails: (deployment?.retainedSettlementRails ?? []).map((rail) => ({
        chainId: String(rail.chainId),
        escrowAddress: rail.escrowAddress,
        usdcAddress: rail.usdcAddress,
        executionOracleConfigured: Boolean(rail.executionOracleBaseUrl),
      })),
    };
  }

  it(`matches the gateway on ${cases.length} handoffs`, async () => {
    const outcomes = new Set<string>();
    for (const c of cases) {
      const record = {
        executionBinding: bindingVariants[c.binding](c.phase),
        sourceApiKeyId: 'platform-main',
        platformHandoffId: '42',
        ricardianHash: c.ricardianHash,
        handoffId: 'sth-42',
        tradeId: c.tradeId,
        phase: c.phase,
        metadata: {},
        reconciliationStatus: 'pending',
      } as unknown as SettlementHandoffRecord;
      const deployment = deployments[c.deployment];
      const service = new OracleSettlementProgressionService(
        { getHandoff: jest.fn().mockResolvedValue(record) } as unknown as SettlementStore,
        {
          fetch: jest
            .fn()
            .mockResolvedValue(
              new Response(JSON.stringify({ success: true, status: 'SUBMITTED' }), { status: 200 }),
            ),
        } as unknown as DownstreamServiceOrchestrator,
        { recordExecutionEvent: jest.fn().mockResolvedValue({}) } as unknown as SettlementService,
        { getTradeStatus: async () => null, getLatestDecision: async () => null },
        () => new Date(),
        deployment as never,
      );
      const old = await existing(() => service.executeHandoff('sth-42', 'req-1'));
      try {
        expectEquivalent(old, C.gatewayOracleProgression, factsFor(record, deployment));
      } catch (error) {
        throw new Error(`case ${JSON.stringify(c)}: ${(error as Error).message}`);
      }
      outcomes.add(old.outcome === 'allow' ? 'allow' : old.message.slice(0, 40));
    }
    // The corpus reaches every gateway outcome, not just a few.
    expect(outcomes.size).toBe(8);
  });
});

describe('policy equivalence: compliance', () => {
  const NOW = Date.now();
  const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

  const audit = {
    reason: 'Documented compliance control action for operator workflow.',
    evidenceLinks: [{ kind: 'ticket' as const, uri: 'https://tickets.agroasys.local/AGRO-1' }],
    ticketRef: 'AGRO-1',
    actorSessionId: 'sess-admin',
    actorWallet: null,
    actorRole: 'admin',
    createdAt: iso(-3_600_000),
    requestedBy: 'uid-admin',
  };
  const principal = {
    sessionReference: 'sha256:sess-admin',
    gatewayRoles: ['operator:read', 'operator:write'],
    operatorActionCapabilities: ['compliance:write'],
    treasuryCapabilities: [],
    writeEnabled: true,
    session: {
      userId: 'uid-admin',
      walletAddress: '0x00000000000000000000000000000000000000aa',
      role: 'admin',
      email: 'admin@agroasys.io',
      capabilities: ['compliance:write'],
      signerAuthorizations: [],
      issuedAt: NOW - 1_000,
      expiresAt: NOW + 60_000,
    },
  } as unknown as GatewayPrincipal;

  const decisionRecord = (
    decisionId: string,
    tradeId: string,
    decidedAtOffset: number,
    over: Partial<ComplianceDecisionRecord> = {},
  ): ComplianceDecisionRecord => ({
    decisionId,
    tradeId,
    decisionType: 'KYT',
    result: 'ALLOW',
    reasonCode: 'CMP_KYT_PASSED',
    provider: 'compliance-provider',
    providerRef: `ref-${decisionId}`,
    subjectId: 'subject-1',
    subjectType: 'counterparty',
    riskLevel: 'low',
    correlationId: `corr-${decisionId}`,
    decidedAt: iso(decidedAtOffset),
    overrideWindowEndsAt: null,
    blockState: 'not_blocked',
    audit,
    ...over,
  });

  const latestVariants: Record<string, Partial<ComplianceDecisionRecord> | null> = {
    none: null,
    allow: {},
    deny: { result: 'DENY', reasonCode: 'CMP_KYT_FAILED' },
    overrideOpen: { reasonCode: 'CMP_OVERRIDE_ACTIVE', overrideWindowEndsAt: iso(3_600_000) },
    overrideExpired: { reasonCode: 'CMP_OVERRIDE_ACTIVE', overrideWindowEndsAt: iso(-60_000) },
  };
  const blockVariants = ['none', 'blocked', 'not_blocked', 'resume_pending'] as const;
  const requestedVariants = [null, 'latest', 'older', 'otherTrade'] as const;

  function seed(latest: string, block: (typeof blockVariants)[number]) {
    const decisions = [decisionRecord('d-other', 'TRD-2', -7_200_000)];
    const latestOverrides = latestVariants[latest];
    if (latestOverrides) {
      decisions.push(
        decisionRecord('d-older', 'TRD-1', -7_200_000, {
          result: 'DENY',
          reasonCode: 'CMP_KYB_FAILED',
        }),
      );
      decisions.push(decisionRecord('d-latest', 'TRD-1', -60_000, latestOverrides));
    }
    const blocks: OracleProgressionBlockRecord[] =
      block === 'none'
        ? []
        : [
            {
              tradeId: 'TRD-1',
              latestDecisionId: latestOverrides ? 'd-latest' : 'd-other',
              blockState: block,
              reasonCode: 'CMP_KYT_FAILED',
              requestId: 'req-seed',
              correlationId: 'corr-seed',
              audit,
              blockedAt: iso(-30_000),
              resumedAt: block === 'not_blocked' ? iso(-10_000) : null,
              updatedAt: iso(-10_000),
            },
          ];
    return createInMemoryComplianceStore(decisions, blocks);
  }

  const fact = (record: ComplianceDecisionRecord | null): ComplianceDecisionFact | null =>
    record && {
      decisionId: record.decisionId,
      tradeId: record.tradeId,
      result: record.result,
      reasonCode: record.reasonCode,
      overrideWindowEndsAt: record.overrideWindowEndsAt,
    };

  async function controlFacts(
    store: ComplianceStore,
    requestedId: string | null,
  ): Promise<ComplianceProgressionControlFacts> {
    const block = await store.getOracleProgressionBlock('TRD-1');
    return {
      tradeId: 'TRD-1',
      blockState: block ? block.blockState : 'none',
      requestedDecision: requestedId ? fact(await store.getDecision(requestedId)) : null,
      latestDecision: fact(await store.getLatestDecision('TRD-1')),
      evaluatedAt: new Date().toISOString(),
    };
  }

  const cases = Object.keys(latestVariants).flatMap((latest) =>
    blockVariants.flatMap((block) =>
      requestedVariants
        .filter(
          (requested) =>
            latestVariants[latest] !== null || requested === null || requested === 'otherTrade',
        )
        .map((requested) => ({ latest, block, requested })),
    ),
  );

  const requestedId = (requested: (typeof requestedVariants)[number]) =>
    requested === null ? null : requested === 'otherTrade' ? 'd-other' : `d-${requested}`;

  it.each(['block', 'resume'] as const)(
    `%s matches the compliance service on ${cases.length} trade states`,
    async (action) => {
      for (const c of cases) {
        const store = seed(c.latest, c.block);
        const service = new ComplianceService(
          store,
          createPassthroughComplianceWriteStore(store, createInMemoryAuditLogStore()),
        );
        const facts = await controlFacts(store, requestedId(c.requested));
        const input = {
          tradeId: 'TRD-1',
          reasonCode: 'CMP_KYT_FAILED',
          decisionId: requestedId(c.requested),
          audit: {
            reason: audit.reason,
            ticketRef: audit.ticketRef,
            evidenceLinks: audit.evidenceLinks,
          },
          principal,
          requestContext: { requestId: 'req-1', correlationId: 'corr-1', startedAtMs: NOW },
          routePath: `/compliance/trades/TRD-1/${action}-oracle-progression`,
          idempotencyKey: `idem-${action}`,
        };
        const old = await existing(() =>
          action === 'block'
            ? service.blockOracleProgression(input)
            : service.resumeOracleProgression(input),
        );
        try {
          expectEquivalent(
            old,
            action === 'block' ? C.complianceProgressionBlock : C.complianceProgressionResume,
            facts,
          );
        } catch (error) {
          throw new Error(`case ${JSON.stringify(c)}: ${(error as Error).message}`);
        }
      }
    },
  );

  it('decision creation rules match request validation', async () => {
    const reasonCodes = [
      ...COMPLIANCE_DENY_ONLY_REASON_CODES,
      'CMP_OVERRIDE_ACTIVE',
      'CMP_KYT_PASSED',
    ];
    const windows = [null, iso(-60_000), iso(3_600_000)];
    let count = 0;
    for (const reasonCode of reasonCodes) {
      for (const result of ['ALLOW', 'DENY'] as const) {
        for (const overrideWindowEndsAt of windows) {
          const old = await existing(() =>
            validateComplianceDecisionCreateRequest({
              tradeId: 'TRD-1',
              decisionType: 'KYT',
              result,
              reasonCode,
              provider: 'compliance-provider',
              providerRef: 'ref-1',
              subjectId: 'subject-1',
              subjectType: 'counterparty',
              riskLevel: 'low',
              correlationId: 'corr-1',
              overrideWindowEndsAt,
              audit: {
                reason: audit.reason,
                ticketRef: audit.ticketRef,
                evidenceLinks: audit.evidenceLinks,
              },
            }),
          );
          expectEquivalent(old, C.complianceDecisionCreate, {
            result,
            reasonCode,
            overrideWindowEndsAt,
            evaluatedAt: new Date().toISOString(),
          });
          count += 1;
        }
      }
    }
    expect(count).toBe(reasonCodes.length * 6);
  });
});
