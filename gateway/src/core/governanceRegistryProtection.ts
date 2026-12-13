/** SPDX-License-Identifier: Apache-2.0 */
import { createHash, randomUUID } from 'node:crypto';
import { EscrowRecoveryRegistry__factory } from '@agroasys/sdk';
import { getAddress, isAddress } from 'ethers';
import type { Pool } from 'pg';
import type { GatewayConfig } from '../config/env';
import { resolveGovernancePreparationTtlSeconds } from '../config/gatewayConfig';
import { GatewayError } from '../errors';
import { appendAuditLogEntry } from './auditLogStore';
import type {
  GovernanceMutationAuditInput,
  GovernanceObservedTransaction,
  GovernanceTransactionVerifier,
} from './governanceMutationTypes';
import type {
  GovernancePreparedTransactionRequest,
  GovernanceSimulationEvidence,
} from './governanceStore';
import { resolveGovernanceTarget } from './governanceRecoveryTarget';

const abi = EscrowRecoveryRegistry__factory.createInterface();
const contain = abi.getFunction('containReconciliation');
const refresh = abi.getFunction('refreshProtection');
const proposedEvent = 'governance.registry_protection.prepared';
const reviewedEvent = 'governance.registry_protection.reviewed';

export type RegistryProtectionAction =
  | { method: 'containReconciliation'; tradeId: string; incidentRef: string }
  | { method: 'refreshProtection'; scope: 'GLOBAL' | 'CLAIMS' | 'TRADE'; tradeId: string };

export interface RegistryProtectionReviewActor {
  actorId: string;
  userId: string;
  walletAddress: string;
  bindingId: string;
  requestId: string;
  correlationId: string;
  route: string;
}

type ProtectionPreparation = {
  action: RegistryProtectionAction;
  audit: GovernanceMutationAuditInput;
  signer: RegistryProtectionReviewActor;
  escrowAddress: string;
  txRequest: GovernancePreparedTransactionRequest;
  simulation: GovernanceSimulationEvidence;
  expiresAt: string;
  reviewHash: string;
};

type ProtectionReview = {
  preparation: ProtectionPreparation;
  reviewer: RegistryProtectionReviewActor;
  reviewedAt: string;
  simulation: GovernanceSimulationEvidence;
};

export function presentRegistryProtection(
  actionId: string,
  {
    action,
    audit,
    escrowAddress,
    txRequest,
    simulation,
    expiresAt,
    reviewHash,
  }: ProtectionPreparation,
) {
  return { actionId, action, audit, escrowAddress, txRequest, simulation, expiresAt, reviewHash };
}

export function parseRegistryProtectionAction(
  input: Record<string, unknown>,
): RegistryProtectionAction {
  const { method, scope, tradeId, incidentRef } = input;
  if (
    typeof tradeId !== 'string' ||
    !/^(0|[1-9][0-9]{0,77})$/.test(tradeId) ||
    BigInt(tradeId) >= 2n ** 256n
  ) {
    throw new GatewayError(400, 'VALIDATION_ERROR', 'A canonical trade ID is required');
  }
  if (
    method === 'containReconciliation' &&
    typeof incidentRef === 'string' &&
    /^0x[0-9a-fA-F]{64}$/.test(incidentRef) &&
    !/^0x0{64}$/.test(incidentRef)
  ) {
    return { method, tradeId, incidentRef: incidentRef.toLowerCase() };
  }
  if (
    method === 'refreshProtection' &&
    (scope === 'GLOBAL' || scope === 'CLAIMS' || scope === 'TRADE') &&
    (scope === 'TRADE' || tradeId === '0')
  ) {
    return { method, scope, tradeId };
  }
  throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid recovery registry protection action');
}

function protectionCalldata(action: RegistryProtectionAction): string {
  if (action.method === 'containReconciliation') {
    return abi.encodeFunctionData('containReconciliation', [action.tradeId, action.incidentRef]);
  }
  const scope = { GLOBAL: 0, CLAIMS: 1, TRADE: 2 }[action.scope];
  return abi.encodeFunctionData('refreshProtection', [scope, action.tradeId]);
}

function reviewHash(preparation: Omit<ProtectionPreparation, 'reviewHash'>): string {
  const { action, signer, escrowAddress, txRequest, expiresAt, audit } = preparation;
  return createHash('sha256')
    .update(
      JSON.stringify([
        'cotsel.registry-protection-review.v1',
        action.method,
        action.tradeId,
        action.method === 'containReconciliation' ? action.incidentRef : action.scope,
        escrowAddress,
        signer.actorId,
        signer.userId,
        signer.bindingId,
        txRequest.chainId,
        txRequest.from,
        txRequest.to,
        txRequest.data,
        txRequest.nonce,
        txRequest.value,
        expiresAt,
        audit.reason,
        audit.ticketRef,
        audit.evidenceLinks.map(({ kind, uri, note }) => [kind, uri, note ?? null]),
      ]),
    )
    .digest('hex');
}

export function isRegistryProtectionTransaction(
  registry: string | null,
  transaction: GovernanceObservedTransaction,
): boolean {
  const selector = transaction.data?.slice(0, 10).toLowerCase();
  return (
    registry !== null &&
    transaction.to?.toLowerCase() === registry &&
    (selector === contain.selector || selector === refresh.selector)
  );
}

const matches = (
  expected: GovernancePreparedTransactionRequest,
  observed: GovernanceObservedTransaction,
) =>
  observed.chainId === expected.chainId &&
  observed.from?.toLowerCase() === expected.from.toLowerCase() &&
  observed.to?.toLowerCase() === expected.to.toLowerCase() &&
  observed.data?.toLowerCase() === expected.data.toLowerCase() &&
  observed.nonce === expected.nonce &&
  observed.value === expected.value;

function isIndependent(
  signer: RegistryProtectionReviewActor,
  reviewer: RegistryProtectionReviewActor,
): boolean {
  return (
    signer.actorId !== reviewer.actorId &&
    signer.userId !== reviewer.userId &&
    signer.bindingId !== reviewer.bindingId &&
    signer.walletAddress.toLowerCase() !== reviewer.walletAddress.toLowerCase()
  );
}

export async function classifyReviewedRegistryProtection(
  pool: Pool,
  escrowAddress: string,
  observed: GovernanceObservedTransaction,
  timestamp: number,
): Promise<'matched' | 'unmatched' | 'intent_mismatch' | 'late_broadcast'> {
  const { rows } = await pool.query<{ review: ProtectionReview }>(
    `SELECT metadata->'review' AS review FROM audit_log
     WHERE event_type = $1 AND status = 'approved'
       AND lower(metadata->'review'->'preparation'->>'escrowAddress') = $2
       AND metadata->'review'->'preparation'->'txRequest'->>'chainId' = $3
       AND lower(metadata->'review'->'preparation'->'txRequest'->>'from') = $4
       AND metadata->'review'->'preparation'->'txRequest'->>'nonce' = $5`,
    [
      reviewedEvent,
      escrowAddress.toLowerCase(),
      String(observed.chainId),
      observed.from?.toLowerCase(),
      String(observed.nonce),
    ],
  );
  if (!rows.length) return 'unmatched';
  let late = false;
  for (const { review } of rows) {
    const { preparation, simulation, reviewer, reviewedAt } = review;
    if (
      !matches(preparation.txRequest, observed) ||
      preparation.reviewHash !== reviewHash(preparation) ||
      !isIndependent(preparation.signer, reviewer) ||
      observed.blockNumber === null ||
      observed.blockNumber <= simulation.blockNumber ||
      timestamp < Math.ceil(Date.parse(reviewedAt) / 1000)
    ) {
      continue;
    }
    if (timestamp * 1000 < Date.parse(preparation.expiresAt)) return 'matched';
    late = true;
  }
  return late ? 'late_broadcast' : 'intent_mismatch';
}

export function createRegistryProtectionService(
  pool: Pool,
  config: GatewayConfig,
  verifier: GovernanceTransactionVerifier,
) {
  async function simulate(tx: GovernancePreparedTransactionRequest) {
    try {
      return await verifier.simulateTransaction(tx);
    } catch {
      throw new GatewayError(409, 'CONFLICT', 'Exact recovery protection simulation failed');
    }
  }

  async function registryFor(method: RegistryProtectionAction['method']): Promise<string> {
    const configured = config.governanceRecoveryRegistry;
    if (!configured || !isAddress(configured)) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Recovery registry is not configured');
    }
    const registry = await resolveGovernanceTarget(
      verifier,
      config.escrowAddress,
      config.chainId,
      method,
    );
    if (registry !== getAddress(configured)) {
      throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Recovery registry identity changed');
    }
    return registry;
  }

  function audit(
    actor: RegistryProtectionReviewActor,
    actionId: string,
    eventType: string,
    status: string,
    input: GovernanceMutationAuditInput,
    evidence: Record<string, unknown>,
  ) {
    return appendAuditLogEntry(pool, {
      eventType,
      actionId,
      status,
      actorId: actor.actorId,
      actorUserId: actor.userId,
      actorWalletAddress: actor.walletAddress,
      requestId: actor.requestId,
      correlationId: actor.correlationId,
      route: actor.route,
      method: 'POST',
      metadata: { audit: input, ...evidence },
    });
  }

  async function get(actionId: string): Promise<ProtectionPreparation> {
    const { rows } = await pool.query<{ preparation: ProtectionPreparation }>(
      `SELECT metadata->'preparation' AS preparation FROM audit_log
       WHERE event_type = $1 AND action_id = $2 AND status = 'prepared' LIMIT 1`,
      [proposedEvent, actionId],
    );
    const preparation = rows[0]?.preparation;
    if (!preparation || Date.parse(preparation.expiresAt) <= Date.now()) {
      throw new GatewayError(
        409,
        'CONFLICT',
        'Recovery registry preparation is missing or expired',
      );
    }
    if (reviewHash(preparation) !== preparation.reviewHash) {
      throw new GatewayError(
        409,
        'CONFLICT',
        'Recovery registry preparation evidence does not match',
      );
    }
    return preparation;
  }

  return {
    get,
    async prepare(
      action: RegistryProtectionAction,
      signer: RegistryProtectionReviewActor,
      input: GovernanceMutationAuditInput,
    ) {
      const to = await registryFor(action.method);
      const nonce = await verifier.getTransactionCount(signer.walletAddress);
      if (!Number.isSafeInteger(nonce) || nonce < 0) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Signer nonce is unavailable');
      }
      const actionId = randomUUID();
      const txRequest: GovernancePreparedTransactionRequest = {
        chainId: config.chainId,
        from: getAddress(signer.walletAddress),
        to,
        value: '0',
        data: protectionCalldata(action),
        nonce,
      };
      const draft: Omit<ProtectionPreparation, 'reviewHash'> = {
        action,
        audit: input,
        signer,
        escrowAddress: getAddress(config.escrowAddress),
        txRequest,
        simulation: await simulate(txRequest),
        expiresAt: new Date(
          Date.now() + resolveGovernancePreparationTtlSeconds(config) * 1000,
        ).toISOString(),
      };
      const preparation = { ...draft, reviewHash: reviewHash(draft) };
      await audit(signer, actionId, proposedEvent, 'prepared', input, { preparation });
      return { actionId, ...preparation };
    },
    async review(
      actionId: string,
      expectedReviewHash: string,
      reviewer: RegistryProtectionReviewActor,
      input: GovernanceMutationAuditInput,
    ) {
      const preparation = await get(actionId);
      if (!isIndependent(preparation.signer, reviewer)) {
        throw new GatewayError(
          403,
          'FORBIDDEN',
          'A different registered administrator must review',
        );
      }
      if (preparation.reviewHash !== expectedReviewHash) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Recovery registry review does not match the prepared action',
        );
      }
      const tx = preparation.txRequest;
      if (
        tx.chainId !== config.chainId ||
        preparation.escrowAddress !== getAddress(config.escrowAddress) ||
        tx.to !== (await registryFor(preparation.action.method)) ||
        tx.nonce !== (await verifier.getTransactionCount(tx.from))
      ) {
        throw new GatewayError(409, 'CONFLICT', 'Recovery registry preparation changed');
      }
      const simulation = await simulate(tx);
      const reviewedAt = new Date().toISOString();
      if (Date.parse(reviewedAt) >= Date.parse(preparation.expiresAt)) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Recovery registry preparation expired during review',
        );
      }
      const review = { preparation, reviewer, reviewedAt, simulation };
      await audit(reviewer, actionId, reviewedEvent, 'approved', input, { review });
      return { actionId, ...review };
    },
  };
}

export type RegistryProtectionService = ReturnType<typeof createRegistryProtectionService>;
