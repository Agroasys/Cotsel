/** SPDX-License-Identifier: Apache-2.0 */
import type { RequestHandler, Router } from 'express';
import {
  decodeGovernanceActionCursor,
  isApprovalGovernanceContractMethod,
  type GovernanceActionRecord,
  type GovernanceActionCategory,
} from '../core/governanceStore';
import { requireGatewayRole } from '../middleware/auth';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import type { GovernanceRouterOptions } from './governance';

const categories: GovernanceActionCategory[] = [
  'unpause',
  'oracle_update',
  'treasury_payout_receiver_update',
];

// Project the current action store. Never associate unrelated calls by category,
// infer votes from submission, or expose the signing payload or session identifier.
export function workflowRecord(
  action: GovernanceActionRecord,
  required: number | null,
  detail = false,
) {
  const {
    actionId,
    category,
    contractMethod,
    status,
    proposalId,
    executedAt,
    expiresAt,
    targetAddress,
    txHash,
    blockNumber,
    errorCode,
    errorMessage,
    requestId,
    correlationId,
    audit,
  } = action;
  const { requestedBy, actorRole, actorWallet, reason, ticketRef, evidenceLinks } = audit;
  const verified =
    action.verificationState === 'verified' &&
    status === 'executed' &&
    Boolean(executedAt) &&
    Boolean(txHash);
  const approval = verified && isApprovalGovernanceContractMethod(contractMethod);
  const approvedBy = approval ? [requestedBy] : [];
  const items = verified
    ? [
        {
          actionId,
          reviewType: approval
            ? 'approve'
            : [
                  'cancelExpiredOracleUpdateProposal',
                  'cancelExpiredTreasuryPayoutAddressUpdateProposal',
                  'cancelUnpauseProposal',
                ].includes(contractMethod)
              ? 'cancel'
              : ['executeOracleUpdate', 'executeTreasuryPayoutAddressUpdate'].includes(
                    contractMethod,
                  )
                ? 'execute'
                : 'other',
          contractMethod,
          status,
          reviewedAt: executedAt,
          reviewedBy: requestedBy,
          // The wallet that signed on chain. The session wallet did not have to be the signer.
          actorWallet: action.finalSignerWallet ?? null,
          actorRole,
          requestId,
          correlationId,
          executedAt,
          txHash,
          blockNumber,
          errorCode,
          errorMessage,
        },
      ]
    : [];
  return {
    approvalId: actionId,
    category,
    request: {
      actionId,
      requestId,
      correlationId,
      requestedAt: action.createdAt,
      requestedBy,
      actorRole,
      actorWallet,
      reason,
      ticketRef,
      evidenceLinks,
    },
    review: {
      approvalsRequired: required,
      approvalCount: null,
      approvedBy,
      latestReviewedAt: approval ? executedAt : null,
      ...(detail ? { items } : {}),
    },
    status: {
      current: status,
      proposalId,
      expiresAt,
      executedAt: verified ? executedAt : null,
      pendingExecution: status === 'broadcast' || status === 'broadcast_pending_verification',
    },
    execution: {
      actionId,
      contractMethod,
      targetAddress,
      txHash,
      blockNumber,
      errorCode,
      errorMessage,
    },
  };
}

export function registerApprovalHistory(
  router: Router,
  authenticate: RequestHandler,
  options: GovernanceRouterOptions,
) {
  async function posture() {
    const queriedAt = new Date().toISOString();
    try {
      return {
        required: await options.governanceStatusService.getApprovalThreshold(),
        freshness: { queriedAt, sourceFreshAt: new Date().toISOString(), available: true },
      };
    } catch {
      return {
        required: null,
        freshness: {
          queriedAt,
          sourceFreshAt: null,
          available: false,
          degradedReason: 'Live governance threshold unavailable. Showing recorded actions only.',
        },
      };
    }
  }
  router.get(
    '/approvals',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const { category, limit = '50', cursor } = req.query;
        const selected = categories.find((c) => c === category);
        if (
          (category !== undefined && !selected) ||
          typeof limit !== 'string' ||
          !/^([1-9][0-9]?|1[0-9]{2}|200)$/.test(limit)
        )
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid category or page size');
        if (cursor !== undefined) {
          try {
            if (
              typeof cursor !== 'string' ||
              cursor.length > 1024 ||
              !/^[-_a-zA-Z0-9]+$/.test(cursor)
            )
              throw new Error();
            const position = decodeGovernanceActionCursor(cursor);
            if (typeof position.actionId !== 'string' || typeof position.createdAt !== 'string')
              throw new Error();
          } catch {
            throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid approval cursor');
          }
        }
        const result = await options.governanceActionStore.list({
          categories: selected ? [selected] : categories,
          limit: Number(limit),
          cursor: typeof cursor === 'string' ? cursor : undefined,
        });
        const { required, freshness } = await posture();
        res.json(
          successResponse({
            ...freshness,
            nextCursor: result.nextCursor,
            items: result.items.map((a) => workflowRecord(a, required)),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );
  router.get(
    '/approvals/:approvalId',
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const id = req.params.approvalId;
        if (typeof id !== 'string' || !id || id.length > 256)
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid approval ID');
        const record = await options.governanceActionStore.get(id);
        if (!record || record.actionId !== id || !categories.includes(record.category))
          throw new GatewayError(404, 'NOT_FOUND', 'Approval action not found');
        const { required, freshness } = await posture();
        res.json(successResponse({ ...freshness, ...workflowRecord(record, required, true) }));
      } catch (error) {
        next(error);
      }
    },
  );
}
