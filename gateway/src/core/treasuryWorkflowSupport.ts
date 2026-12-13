/** SPDX-License-Identifier: Apache-2.0 */
import type { AuthSession, SignerAuthorization } from './authSessionClient';
import { GatewayError } from '../errors';
import {
  resolveGatewayActorKey,
  resolveTreasuryCapabilities,
  type AuthorizedSignerBinding,
} from '../middleware/auth';
import type { TreasuryWorkflowMutationContext } from './treasuryWorkflowService';

interface TreasuryEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

function isAuthorizedSignerBinding(
  binding: SignerAuthorization | AuthorizedSignerBinding | undefined,
): binding is AuthorizedSignerBinding {
  return Boolean(binding && 'policy' in binding);
}

function breakGlassEvidence(session: AuthSession) {
  return {
    active: session.breakGlass?.active ?? false,
    reason: session.breakGlass?.reason ?? null,
    expiresAt: session.breakGlass?.expiresAt ?? null,
    reviewedAt: session.breakGlass?.reviewedAt ?? null,
    reviewedBy: session.breakGlass?.reviewedBy ?? null,
    reviewStatus: session.breakGlass?.reviewStatus ?? null,
  };
}

export function assertRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', message);
  }

  return value as Record<string, unknown>;
}

export async function parseTreasuryResponse<T>(
  response: Response,
  fallbackMessage: string,
): Promise<T> {
  const text = await response.text();
  let payload: TreasuryEnvelope<T> | null = null;

  if (text.trim()) {
    try {
      payload = JSON.parse(text) as TreasuryEnvelope<T>;
    } catch {
      payload = null;
    }
  }

  if (response.status === 404) {
    throw new GatewayError(404, 'NOT_FOUND', fallbackMessage);
  }

  if (response.status === 409) {
    throw new GatewayError(409, 'CONFLICT', fallbackMessage, {
      upstream: 'treasury',
    });
  }

  if (response.status >= 400) {
    throw new GatewayError(
      response.status === 400 ? 400 : 502,
      response.status === 400 ? 'VALIDATION_ERROR' : 'UPSTREAM_UNAVAILABLE',
      fallbackMessage,
      {
        upstream: 'treasury',
        upstreamStatus: response.status,
      },
    );
  }

  if (!payload?.success) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', fallbackMessage, { upstream: 'treasury' });
  }

  if (!Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new GatewayError(502, 'UPSTREAM_UNAVAILABLE', fallbackMessage, {
      upstream: 'treasury',
      reason: 'invalid_payload',
    });
  }

  return payload.data as T;
}

export function buildTreasuryMetadata(
  context: TreasuryWorkflowMutationContext,
): Record<string, unknown> {
  const effectiveTreasuryCapabilities = resolveTreasuryCapabilities(context.session);
  const signerPolicy = context.signerPolicy ?? {
    required: false,
    result: 'not_required' as const,
  };
  const authorizedBinding = isAuthorizedSignerBinding(signerPolicy.binding)
    ? signerPolicy.binding
    : null;
  const breakGlass = breakGlassEvidence(context.session);
  return {
    gatewayActorKey: resolveGatewayActorKey(context.session),
    gatewayUserId: context.session.userId,
    gatewayWalletAddress: context.session.walletAddress,
    gatewayRole: context.session.role,
    gatewayTreasuryCapabilitiesRaw: context.session.capabilities ?? null,
    gatewayTreasuryCapabilitiesEffective: effectiveTreasuryCapabilities,
    requestId: context.requestContext?.requestId ?? null,
    correlationId: context.requestContext?.correlationId ?? null,
    signerPolicyRequired: signerPolicy.required,
    signerPolicyResult: signerPolicy.result,
    signerPolicyActionClass: signerPolicy.actionClass ?? null,
    signerPolicyEnvironment:
      authorizedBinding?.policy.environment ?? signerPolicy.binding?.environment ?? null,
    signerPolicyReason: authorizedBinding?.policy.reason ?? null,
    signerBindingId: signerPolicy.binding?.bindingId ?? null,
    signerBindingEnvironment: signerPolicy.binding?.environment ?? null,
    signerBindingWallet: signerPolicy.binding?.walletAddress ?? null,
    signerActualWallet: signerPolicy.binding?.walletAddress ?? null,
    operatorSessionReference: context.sessionReference,
    operatorAccountId: context.session.accountId ?? null,
    operatorUserId: context.session.userId,
    operatorWalletAddress: context.session.walletAddress ?? null,
    breakGlassActive: breakGlass.active,
    breakGlassReason: breakGlass.reason,
    breakGlassExpiresAt: breakGlass.expiresAt,
    breakGlassReviewedAt: breakGlass.reviewedAt,
    breakGlassReviewedBy: breakGlass.reviewedBy,
    breakGlassReviewStatus: breakGlass.reviewStatus,
    auditReason: context.audit.reason,
    auditTicketRef: context.audit.ticketRef,
    auditEvidenceReferences: context.audit.evidenceReferences ?? [],
    ...(context.audit.metadata ?? {}),
  };
}
