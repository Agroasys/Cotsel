/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { RequestHandler, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { validateGovernanceAuditInput } from '../core/governanceMutationValidation';
import { UNCONFIGURED_CONTAINMENT_EVIDENCE } from '../core/containmentEvidence';
import { requireClearanceReview } from '../core/governanceClearanceReview';
import type { UnpauseProposalState } from '../core/governanceStatusService';
import type { GovernanceActionPrepared } from '../core/governanceMutationTypes';
import type { IdempotencyStore } from '../core/idempotencyStore';
import { createIdempotencyMiddleware } from '../middleware/idempotency';
import { GatewayError } from '../errors';
import { WRITE_RATE_LIMIT } from '../httpSecurity';
import { resolveGatewayActorKey } from '../middleware/auth';
import {
  bindActiveUnpauseProposal,
  type GovernanceUnpauseBinding,
  normalizeUnpauseBinding,
  sameUnpauseBinding,
} from '../core/governanceUnpauseBinding';
import {
  getAuthorizedGovernanceSigner,
  getMutationContext,
  prepareAndRespond,
} from './governanceMutationRouteSupport';
import type { GovernanceDirectSignRouterOptions } from './governanceDirectSignRouteTypes';

export function registerGovernanceCorePrepareRoutes(
  router: Router,
  idempotency: RequestHandler,
  idempotencyStore: IdempotencyStore,
  options: GovernanceDirectSignRouterOptions,
): void {
  router.post('/governance/pause/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const status = await options.governanceReader.getGovernanceStatus();
      if (status.paused) {
        throw new GatewayError(409, 'CONFLICT', 'Protocol is already paused');
      }

      return options.mutationService.prepareAction({
        category: 'pause',
        contractMethod: 'pause',
        routePath: req.originalUrl || req.path,
        audit,
        principal,
        signerWallet,
        requestContext,
        signerBinding,
        idempotencyKey,
      });
    }),
  );

  router.post('/governance/unpause/proposal/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const unpauseBinding = normalizeUnpauseBinding({
        ...req.body,
        tradeId: req.body?.tradeId ?? '0',
      });
      const status = await options.governanceReader.getGovernanceStatus();
      if (unpauseBinding.scope === 'GLOBAL' && !status.paused) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Protocol must be paused before creating an unpause proposal',
        );
      }
      if (unpauseBinding.scope === 'CLAIMS' && !status.claimsPaused) {
        throw new GatewayError(409, 'CONFLICT', 'Claims are not currently paused');
      }
      if (unpauseBinding.scope === 'GLOBAL' && !status.oracleActive) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Oracle must be active before creating an unpause proposal',
        );
      }

      return options.mutationService.prepareAction({
        category: 'unpause',
        contractMethod: 'proposeUnpause',
        unpauseBinding,
        tradeId: unpauseBinding.tradeId,
        routePath: req.originalUrl || req.path,
        audit,
        principal,
        signerWallet,
        requestContext,
        signerBinding,
        idempotencyKey,
      });
    }),
  );

  // Bound evidence checks and idempotent replays per authenticated operator.
  // The shared Redis limiter at the Gateway edge also applies.
  const approvalRateLimit = rateLimit({
    windowMs: WRITE_RATE_LIMIT.burst.windowSeconds * 1000,
    limit: WRITE_RATE_LIMIT.burst.limit,
    keyGenerator: (req) => resolveGatewayActorKey(req.gatewayPrincipal!.session),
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
  const approvalIdempotency = createIdempotencyMiddleware(idempotencyStore, {
    beforeSuccessfulReplay: async (req, result) => {
      if (req.body?.clearanceReview === undefined) return;
      const { signerWallet } = getAuthorizedGovernanceSigner(
        req,
        options.config,
        'Handing off privileged governance approval',
      );
      const cached = (result as { data?: GovernanceActionPrepared } | null)?.data;
      const proposal = await options.governanceReader.getUnpauseProposalState();
      const binding = bindActiveUnpauseProposal(proposal);
      if (
        !cached?.signing.unpauseBinding ||
        cached.signing.signerWallet.toLowerCase() !== signerWallet.toLowerCase() ||
        !cached.expiresAt ||
        Date.parse(cached.expiresAt) <= Date.now() ||
        !sameUnpauseBinding(cached.signing.unpauseBinding, binding) ||
        (await options.governanceReader.hasApprovedUnpause(signerWallet))
      ) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'The prepared unpause approval is no longer current',
        );
      }
      await verifyApprovalEvidence(options, proposal, binding, req.body?.clearanceReview);
    },
  });
  router.post(
    '/governance/unpause/proposal/approve/prepare',
    approvalRateLimit,
    approvalIdempotency,
    (req, res, next) =>
      prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
        const { principal, requestContext, idempotencyKey } = getMutationContext(req);
        const audit = validateGovernanceAuditInput(req.body);
        const proposal = await options.governanceReader.getUnpauseProposalState();
        const unpauseBinding = bindActiveUnpauseProposal(proposal);
        const review = await verifyApprovalEvidence(
          options,
          proposal,
          unpauseBinding,
          req.body?.clearanceReview,
        );

        if (await options.governanceReader.hasApprovedUnpause(signerWallet)) {
          throw new GatewayError(
            409,
            'CONFLICT',
            'Caller has already approved the active unpause proposal',
          );
        }

        return options.mutationService.prepareAction({
          category: 'unpause',
          contractMethod: 'approveUnpause',
          routePath: req.originalUrl || req.path,
          reconciliationEvidence: review?.evidence,
          unpauseBinding,
          tradeId: unpauseBinding.tradeId,
          revalidateBeforeHandoff: async () => {
            const current = await options.governanceReader.getUnpauseProposalState();
            if (
              !sameUnpauseBinding(bindActiveUnpauseProposal(current), unpauseBinding) ||
              current.clearanceCertificateHash !== proposal.clearanceCertificateHash
            ) {
              throw new GatewayError(
                409,
                'CONFLICT',
                'The unpause proposal changed before wallet handoff',
              );
            }
            await review?.revalidate();
          },
          audit,
          principal,
          signerWallet,
          requestContext,
          signerBinding,
          idempotencyKey,
        });
      }),
  );

  router.post('/governance/unpause/proposal/cancel/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const proposal = await options.governanceReader.getUnpauseProposalState();
      const unpauseBinding = bindActiveUnpauseProposal(proposal, true);

      return options.mutationService.prepareAction({
        category: 'unpause',
        contractMethod: 'cancelUnpauseProposal',
        unpauseBinding,
        tradeId: unpauseBinding.tradeId,
        revalidateBeforeHandoff: async () => {
          const current = bindActiveUnpauseProposal(
            await options.governanceReader.getUnpauseProposalState(),
            true,
          );
          if (!sameUnpauseBinding(current, unpauseBinding)) {
            throw new GatewayError(
              409,
              'CONFLICT',
              'The unpause proposal changed before wallet handoff',
            );
          }
        },
        routePath: req.originalUrl || req.path,
        audit,
        principal,
        signerWallet,
        requestContext,
        signerBinding,
        idempotencyKey,
      });
    }),
  );

  router.post('/governance/claims/pause/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const status = await options.governanceReader.getGovernanceStatus();
      if (status.claimsPaused) {
        throw new GatewayError(409, 'CONFLICT', 'Claims are already paused');
      }

      return options.mutationService.prepareAction({
        category: 'claims_pause',
        contractMethod: 'pauseClaims',
        routePath: req.originalUrl || req.path,
        audit,
        principal,
        signerWallet,
        requestContext,
        signerBinding,
        idempotencyKey,
      });
    }),
  );

  router.post('/governance/claims/unpause/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const status = await options.governanceReader.getGovernanceStatus();
      if (!status.claimsPaused) {
        throw new GatewayError(409, 'CONFLICT', 'Claims are not currently paused');
      }

      return options.mutationService.prepareAction({
        category: 'claims_unpause',
        contractMethod: 'proposeUnpause',
        unpauseBinding: normalizeUnpauseBinding({
          scope: 'CLAIMS',
          tradeId: '0',
          incidentRef: req.body?.incidentRef,
        }),
        tradeId: '0',
        routePath: req.originalUrl || req.path,
        audit,
        principal,
        signerWallet,
        requestContext,
        signerBinding,
        idempotencyKey,
      });
    }),
  );

  router.post('/governance/treasury/sweep/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async () => {
      // Legacy claimTreasury() can change the approved amount or receiver at execution.
      // Keep the route for older clients but never hand out an unbounded transaction.
      throw new GatewayError(
        409,
        'CONFLICT',
        'Treasury sweep preparation requires an execution path bound to an independently approved batch amount and receiver.',
        { reason: 'TREASURY_SWEEP_INTENT_UNSUPPORTED' },
      );
    }),
  );
}

async function verifyApprovalEvidence(
  options: GovernanceDirectSignRouterOptions,
  proposal: UnpauseProposalState,
  binding: GovernanceUnpauseBinding,
  clearanceReview: unknown,
) {
  const live = options.containmentEvidence ?? UNCONFIGURED_CONTAINMENT_EVIDENCE;
  const certificateHash = proposal.clearanceCertificateHash;
  if (certificateHash && !/^0x0{64}$/i.test(certificateHash)) {
    return requireClearanceReview({
      raw: clearanceReview,
      binding,
      certificateHash,
      live,
      readEpisode: options.readClearanceEpisode,
      timeoutMs: options.config.rpcReadTimeoutMs,
    });
  }
  if (clearanceReview !== undefined) {
    throw new GatewayError(
      409,
      'CONFLICT',
      'The active proposal does not bind a clearance certificate',
    );
  }
  if (binding.scope !== 'TRADE') return;

  const revalidate = async () => {
    const recovery = await live.requireRecovery({
      tradeId: binding.tradeId,
      incidentRef: binding.incidentRef,
    });
    // The release refuses such a proposal, so its approval would unpause a trade that stays contained.
    if (
      recovery.decision === 'reconciliation_recovery_verified' &&
      !(Date.parse(proposal.createdAt ?? '') > Date.parse(recovery.evidence.lastDivergenceAt))
    ) {
      throw new GatewayError(
        409,
        'CONFLICT',
        'The trade was found wrong again after this proposal was made. Make a new proposal',
        { reason: 'proposal_predates_divergence', tradeId: binding.tradeId },
      );
    }
    return recovery;
  };
  const recovery = await revalidate();
  return {
    evidence: {
      decision: recovery.decision,
      tradeId: binding.tradeId,
      incidentRef: binding.incidentRef,
      ...recovery.evidence,
    },
    revalidate,
  };
}
