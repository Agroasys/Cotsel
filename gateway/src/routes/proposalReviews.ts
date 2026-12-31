/** SPDX-License-Identifier: Apache-2.0 */
import { rateLimit } from 'express-rate-limit';
import { gatewayRateLimitPolicy } from '../httpSecurity';
import type { RequestHandler, Router } from 'express';
import { buildOperatorCapabilitySnapshot } from '../core/operatorCapabilities';
import { requireAuthorizedSignerBinding, requireGatewayRole } from '../middleware/auth';
import { UNCONFIGURED_CONTAINMENT_EVIDENCE } from '../core/containmentEvidence';
import type { UnpauseProposalState } from '../core/governanceStatusService';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import type { GovernanceRouterOptions } from './governance';

type Category = 'oracle' | 'payout' | 'unpause';
type Candidate = { category: Category; id: number };
type Recovery = { tradeId: string; incidentRef: string };

/** The recovery that preparing this approval must prove. A certificate is reviewed at prepare. */
function recoveryToProve(proposal: UnpauseProposalState): Recovery | null {
  const certified =
    proposal.clearanceCertificateHash && !/^0x0{64}$/i.test(proposal.clearanceCertificateHash);
  if (certified || proposal.scope !== 'TRADE' || !proposal.tradeId || !proposal.incidentRef)
    return null;
  return { tradeId: proposal.tradeId, incidentRef: proposal.incidentRef };
}

const recoveryHolds = (options: GovernanceRouterOptions, recovery: Recovery) =>
  (options.containmentEvidence ?? UNCONFIGURED_CONTAINMENT_EVIDENCE).requireRecovery(recovery).then(
    () => true,
    () => false,
  );

export function registerProposalReviews(
  router: Router,
  authenticate: RequestHandler,
  options: GovernanceRouterOptions,
) {
  // Bound this route even when the router is mounted without the shared edge limiter.
  const reviewPolicy = gatewayRateLimitPolicy({ method: 'GET', path: '/governance/reviews' })!;
  const reviewLimiter = rateLimit({
    windowMs: reviewPolicy.burst.windowSeconds * 1000,
    limit: reviewPolicy.burst.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        error: 'Rate limit exceeded. Retry after the provided delay.',
        retryAfterSeconds: Number(res.getHeader('Retry-After')),
      });
    },
  });
  router.get(
    '/governance/reviews',
    reviewLimiter,
    authenticate,
    requireGatewayRole('operator:read'),
    async (req, res, next) => {
      try {
        const principal = req.gatewayPrincipal;
        if (!principal) throw new GatewayError(401, 'AUTH_REQUIRED', 'Operator session required');
        const { signer, offset = '0' } = req.query;
        if (typeof offset !== 'string' || !/^(0|[1-9][0-9]{0,5})$/.test(offset))
          throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid review offset');
        const api = options.governanceStatusService;
        const writable = buildOperatorCapabilitySnapshot(principal, options.config).actions
          .governanceWrite;
        if (signer !== undefined) {
          if (typeof signer !== 'string' || !writable)
            throw new GatewayError(403, 'FORBIDDEN', 'Governance signer access required');
          requireAuthorizedSignerBinding(
            principal,
            options.config,
            'governance',
            signer,
            'Reviewing governance proposals',
          );
        }
        const status = await api.getGovernanceStatus();
        const candidates: Candidate[] = [];
        if (status.hasActiveUnpauseProposal) candidates.push({ category: 'unpause', id: 0 });
        for (const id of status.activeOracleProposalIds)
          candidates.push({ category: 'oracle', id });
        for (const id of status.activeTreasuryPayoutReceiverProposalIds)
          candidates.push({ category: 'payout', id });
        const required = status.governanceApprovalsRequired;
        const start = Number(offset);
        const results = await Promise.allSettled(
          candidates.slice(start, start + 8).map(async ({ category, id }) => {
            let count: number,
              reference: string,
              expiresAt: string,
              target: string,
              proposer: string | undefined;
            let recovery: Recovery | null = null;
            let proposal: Parameters<NonNullable<GovernanceRouterOptions['simulateApproval']>>[0];
            if (category === 'unpause') {
              const current = await api.getUnpauseProposalState();
              if (current.superseded) return null;
              if (
                !current.hasActiveProposal ||
                current.executed ||
                !current.proposalNonce ||
                !current.expiresAt ||
                !current.proposalHash ||
                !current.scope
              )
                throw new Error('Unpause proposal changed');
              proposal = {
                category,
                nonce: current.proposalNonce,
                proposalHash: current.proposalHash,
              };
              count = current.approvalCount;
              reference = current.proposalNonce;
              expiresAt = current.expiresAt;
              proposer = current.proposer;
              target = [current.scope, current.tradeId, current.proposalHash].join(' · ');
              recovery = recoveryToProve(current);
            } else {
              const current = await (category === 'oracle'
                ? api.getOracleProposalState(id)
                : api.getTreasuryPayoutReceiverProposalState(id));
              if (current?.superseded) return null;
              if (
                !current ||
                current.proposalId !== id ||
                current.executed ||
                current.cancelled ||
                current.expired ||
                !current.expiresAt
              )
                throw new Error('Proposal changed');
              count = current.approvalCount;
              proposal = { category, id };
              reference = String(id);
              expiresAt = current.expiresAt;
              target = current.targetAddress;
              proposer = current.proposer;
            }
            let state = 'pending';
            if (Date.parse(expiresAt) <= Date.now()) state = 'expired';
            else if (count >= required) state = 'quorum';
            else if (typeof signer === 'string' && proposer) {
              if (proposer.toLowerCase() === signer.toLowerCase()) state = 'proposer';
              else {
                const voted = await (category === 'unpause'
                  ? api.hasApprovedUnpause(signer)
                  : category === 'oracle'
                    ? api.hasApprovedOracleProposal(id, signer)
                    : api.hasApprovedTreasuryPayoutReceiverProposal(id, signer));
                if (voted === true) state = 'reviewed';
                else if (
                  voted === false &&
                  options.simulateApproval &&
                  (await options.simulateApproval(proposal, signer).catch(() => false)) &&
                  (!recovery || (await recoveryHolds(options, recovery)))
                )
                  state = 'eligible';
              }
            }
            return { category, reference, target, count, required, expiresAt, state };
          }),
        );
        const items = results.flatMap((r) =>
          r.status === 'fulfilled' && r.value ? [r.value] : [],
        );
        res.set('Cache-Control', 'private, no-store').json(
          successResponse({
            items,
            partial: results.some((r) => r.status === 'rejected'),
            nextOffset: start + 8 < candidates.length ? start + 8 : null,
            signer: signer ?? null,
            queriedAt: new Date().toISOString(),
          }),
        );
      } catch (error) {
        next(error);
      }
    },
  );
}
