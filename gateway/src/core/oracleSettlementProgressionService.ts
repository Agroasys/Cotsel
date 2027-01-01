import type { GatewayConfig } from '../config/gatewayConfig';
import type { DownstreamServiceKey } from './serviceRegistry';
import {
  parseSettlementFundedBinding,
  TRANSACTION_FINALITY_MODEL_VERSION,
  type SettlementFundedBinding,
} from '@agroasys/sdk';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { diagnosticReason, GatewayError } from '../errors';
import { COMPLIANCE_HOLD, findComplianceHold } from './complianceHold';
import type { ComplianceStore } from './complianceStore';
import type { DownstreamServiceOrchestrator } from './serviceOrchestrator';
import type { SettlementService } from './settlementService';
import type { SettlementHandoffRecord, SettlementStore } from './settlementStore';

const ORACLE_PATH_BY_PHASE = {
  initial_release_after_custody_and_documents: '/api/oracle/release-stage1',
  inspection_available_standard: '/api/oracle/confirm-inspection-available/standard',
  inspection_available_packaged_local: '/api/oracle/confirm-inspection-available/packaged-local',
  final_release_after_notice_deadline: '/api/oracle/finalize-trade',
} as const;

type ExecutableSettlementPhase = keyof typeof ORACLE_PATH_BY_PHASE;

const ACCEPTED_ORACLE_STATUSES = new Set(['SUBMITTED', 'CONFIRMED']);

/**
 * WP-2 H-02. The Oracle status string alone never makes an execution final;
 * it must carry a finalized position in the same shared model version.
 */
function isOracleFinalized(finality: unknown): boolean {
  if (!finality || typeof finality !== 'object') return false;
  const position = finality as Record<string, unknown>;
  return (
    position.modelVersion === TRANSACTION_FINALITY_MODEL_VERSION &&
    position.state === 'finalized' &&
    position.final === true
  );
}

export interface OracleExecutionTarget {
  phase: ExecutableSettlementPhase;
  path: string;
  oracleService: DownstreamServiceKey;
  fundedBinding: SettlementFundedBinding;
}

export interface OracleSettlementProgressionResult {
  handoffId: string;
  phase: ExecutableSettlementPhase;
  oraclePath: string;
  disposition: 'submitted' | 'already_completed';
  oracle: Record<string, unknown>;
}

export class OracleSettlementProgressionService {
  constructor(
    private readonly settlementStore: SettlementStore,
    private readonly orchestrator: DownstreamServiceOrchestrator,
    private readonly settlementService: SettlementService,
    private readonly complianceStore: Pick<ComplianceStore, 'getTradeStatus' | 'getLatestDecision'>,
    private readonly now: () => Date = () => new Date(),
    private readonly deployment?: Pick<
      GatewayConfig,
      'chainId' | 'escrowAddress' | 'usdcAddress' | 'retainedSettlementRails'
    >,
  ) {}

  /** Checks the stored instruction and picks its Oracle. Every path that can move funds uses it. */
  resolveExecution(handoff: SettlementHandoffRecord): OracleExecutionTarget {
    const { handoffId } = handoff;
    if (!/^\d+$/.test(handoff.tradeId)) {
      throw new GatewayError(
        409,
        'CONFLICT',
        'Settlement handoff is not bound to a numeric on-chain trade identifier',
        { handoffId, tradeId: handoff.tradeId },
      );
    }

    let fundedBinding;
    try {
      fundedBinding = parseSettlementFundedBinding(handoff.executionBinding);
    } catch {
      throw new GatewayError(409, 'CONFLICT', 'Original funded progression binding is required');
    }
    if (
      fundedBinding.ownerServiceId !== handoff.sourceApiKeyId ||
      fundedBinding.sourceOperationId !== handoff.platformHandoffId ||
      fundedBinding.tradeId !== handoff.tradeId ||
      fundedBinding.phase !== handoff.phase ||
      fundedBinding.ricardianHash !== handoff.ricardianHash?.toLowerCase()
    )
      throw new GatewayError(
        409,
        'CONFLICT',
        'Stored progression differs from its immutable funded binding',
      );
    const phase = this.requireExecutablePhase(handoff);
    let oracleService: DownstreamServiceKey;
    if (
      this.deployment &&
      String(this.deployment.chainId) === fundedBinding.chainId &&
      this.deployment.escrowAddress.toLowerCase() === fundedBinding.escrowAddress &&
      this.deployment.usdcAddress.toLowerCase() === fundedBinding.tokenAddress
    )
      oracleService = 'oracle';
    else {
      const retained = this.deployment?.retainedSettlementRails?.find(
        (rail) =>
          String(rail.chainId) === fundedBinding.chainId &&
          rail.escrowAddress === fundedBinding.escrowAddress &&
          rail.usdcAddress === fundedBinding.tokenAddress &&
          rail.executionOracleBaseUrl,
      );
      if (!retained)
        throw new GatewayError(
          503,
          'UPSTREAM_UNAVAILABLE',
          'Original funded deployment has no approved retained Oracle executor',
        );
      oracleService = `retained_oracle:${retained.chainId}:${retained.escrowAddress}`;
    }
    return { phase, path: ORACLE_PATH_BY_PHASE[phase], oracleService, fundedBinding };
  }

  async executeHandoff(
    handoffId: string,
    requestId: string,
  ): Promise<OracleSettlementProgressionResult> {
    const handoff = await this.settlementStore.getHandoff(handoffId);
    if (!handoff) {
      throw new GatewayError(404, 'NOT_FOUND', 'Settlement handoff not found', { handoffId });
    }

    const { phase, path, oracleService, fundedBinding } = this.resolveExecution(handoff);
    await this.assertNoComplianceHold(handoff);
    const response = await this.orchestrator.fetch(oracleService, {
      method: 'POST',
      path,
      body: { tradeId: handoff.tradeId, requestId, fundedBinding },
      readOnly: false,
      authenticated: true,
      operation: `oracle:settlement:${phase}`,
      requestContext: { requestId, correlationId: requestId },
    });
    const body = await this.readResponseBody(response, handoff);

    const oracleStatus = typeof body.status === 'string' ? body.status : null;
    if (
      !response.ok ||
      body.success !== true ||
      oracleStatus === null ||
      !ACCEPTED_ORACLE_STATUSES.has(oracleStatus)
    ) {
      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Oracle did not submit the settlement progression transaction',
        { handoffId, phase, upstreamStatus: response.status, oracleStatus },
      );
    }

    await this.recordOracleOutcome(
      handoff,
      { phase, path },
      { ...body, status: oracleStatus },
      requestId,
      response.status,
    );

    return {
      handoffId,
      phase,
      oraclePath: path,
      disposition: body.idempotent === true ? 'already_completed' : 'submitted',
      oracle: body,
    };
  }

  private async assertNoComplianceHold({
    handoffId,
    tradeId,
  }: SettlementHandoffRecord): Promise<void> {
    let hold;
    try {
      hold = await findComplianceHold(tradeId, this.complianceStore);
    } catch (error) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'The compliance record could not be read',
        { handoffId },
        { reason: diagnosticReason(error) },
      );
    }
    if (hold) throw new GatewayError(409, 'CONFLICT', hold, { handoffId, reason: COMPLIANCE_HOLD });
  }

  /** Records a transaction the Oracle reports. A repeat with the same request ID adds nothing. */
  async recordOracleOutcome(
    handoff: SettlementHandoffRecord,
    { phase, path }: Pick<OracleExecutionTarget, 'phase' | 'path'>,
    body: Record<string, unknown>,
    requestId: string,
    upstreamStatus: number,
  ): Promise<void> {
    const executionStatus =
      body.status === 'CONFIRMED' && isOracleFinalized(body.finality) ? 'confirmed' : 'submitted';
    const txHash =
      typeof body.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(body.txHash)
        ? body.txHash
        : null;
    if (typeof body.txHash === 'string' && txHash === null) {
      throw new GatewayError(
        502,
        'UPSTREAM_UNAVAILABLE',
        'Oracle returned an invalid transaction hash',
        {
          handoffId: handoff.handoffId,
          phase,
          upstreamStatus,
        },
      );
    }

    await this.settlementService.recordExecutionEvent({
      handoffId: handoff.handoffId,
      eventType: executionStatus,
      executionStatus,
      reconciliationStatus: handoff.reconciliationStatus,
      providerStatus: `oracle_${executionStatus}`,
      txHash,
      detail: `Oracle ${executionStatus} settlement progression for ${phase}`,
      metadata: {
        oraclePath: path,
        oraclePhase: phase,
        oracleActionKey: body.actionKey,
        oracleIdempotencyKey: body.idempotencyKey,
        oracleBlockNumber: body.blockNumber,
        oracleIdempotent: body.idempotent === true,
        oracleStatus: body.status,
        oracleFinality: body.finality ?? null,
      },
      observedAt: this.now().toISOString(),
      requestId,
    });
  }

  private requireExecutablePhase(handoff: SettlementHandoffRecord): ExecutableSettlementPhase {
    if (handoff.phase === 'final_release_after_notice_deadline')
      throw new GatewayError(
        409,
        'CONFLICT',
        'settlement_activation_blocked: Governed Oracle deadline release requires approved enforceable dispute protection and independent acceptance.',
        { handoffId: handoff.handoffId, phase: handoff.phase },
      );
    if (handoff.phase === 'final_release_after_inspection_acceptance')
      throw new GatewayError(
        409,
        'CONFLICT',
        'Buyer-signed inspection acceptance is required. Oracle execution cannot substitute deadline finalization.',
        { handoffId: handoff.handoffId, phase: handoff.phase },
      );

    if (handoff.phase in ORACLE_PATH_BY_PHASE) {
      return handoff.phase as ExecutableSettlementPhase;
    }

    throw new GatewayError(
      409,
      'CONFLICT',
      'This settlement phase does not support automatic oracle progression',
      { handoffId: handoff.handoffId, phase: handoff.phase },
    );
  }

  private async readResponseBody(
    response: Response,
    handoff: SettlementHandoffRecord,
  ): Promise<Record<string, unknown>> {
    try {
      const body = (await response.json()) as unknown;
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        return body as Record<string, unknown>;
      }
    } catch {
      // The normalized error below avoids returning upstream response bodies.
    }

    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', 'Oracle returned an invalid response', {
      handoffId: handoff.handoffId,
      phase: handoff.phase,
      oracleStatus: response.status,
    });
  }
}
