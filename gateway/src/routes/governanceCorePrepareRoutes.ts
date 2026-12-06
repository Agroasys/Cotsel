/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { RequestHandler, Router } from 'express';
import { validateGovernanceAuditInput } from '../core/governanceMutationValidation';
import { UNCONFIGURED_CONTAINMENT_EVIDENCE } from '../core/containmentEvidence';
import { GatewayError } from '../errors';
import {
  bindActiveUnpauseProposal,
  normalizeUnpauseBinding,
  sameUnpauseBinding,
} from '../core/governanceUnpauseBinding';
import { getMutationContext, prepareAndRespond } from './governanceMutationRouteSupport';
import type { GovernanceDirectSignRouterOptions } from './governanceDirectSignRouteTypes';

export function registerGovernanceCorePrepareRoutes(
  router: Router,
  idempotency: RequestHandler,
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

  router.post('/governance/unpause/proposal/approve/prepare', idempotency, (req, res, next) =>
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const proposal = await options.governanceReader.getUnpauseProposalState();
      if (
        proposal.clearanceCertificateHash &&
        !/^0x0{64}$/i.test(proposal.clearanceCertificateHash)
      ) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Certificate recovery requires the reviewed complete-incident evidence workflow',
          { reason: 'clearance_certificate_review_not_enabled' },
        );
      }
      const unpauseBinding = bindActiveUnpauseProposal(proposal);

      // A trade-scoped unpause is decided from signed reconciliation evidence
      // (review R02): either reconciliation positively has no containment for
      // the trade (Q1), or the proposal's exact incident has a verified, signed
      // clearance (Q2). Each approver's prepare re-checks; this is where the
      // gateway can still refuse. Missing, stale or invalid evidence refuses.
      let reconciliationEvidence: Record<string, unknown> | undefined;
      if (unpauseBinding.scope === 'TRADE') {
        if (!proposal.tradeId || !proposal.incidentRef) {
          throw new GatewayError(
            409,
            'CONFLICT',
            'The trade-scoped proposal names no trade or incident',
          );
        }
        const recovery = await (
          options.containmentEvidence ?? UNCONFIGURED_CONTAINMENT_EVIDENCE
        ).requireRecovery({ tradeId: proposal.tradeId, incidentRef: proposal.incidentRef });
        reconciliationEvidence = {
          decision: recovery.decision,
          tradeId: proposal.tradeId,
          incidentRef: proposal.incidentRef,
          ...recovery.evidence,
        };
      }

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
        reconciliationEvidence,
        unpauseBinding,
        tradeId: unpauseBinding.tradeId,
        revalidateBeforeHandoff: async () => {
          const current = bindActiveUnpauseProposal(
            await options.governanceReader.getUnpauseProposalState(),
          );
          if (!sameUnpauseBinding(current, unpauseBinding)) {
            throw new GatewayError(
              409,
              'CONFLICT',
              'The unpause proposal changed before wallet handoff',
            );
          }
          if (unpauseBinding.scope === 'TRADE') {
            await (
              options.containmentEvidence ?? UNCONFIGURED_CONTAINMENT_EVIDENCE
            ).requireRecovery({
              tradeId: unpauseBinding.tradeId,
              incidentRef: unpauseBinding.incidentRef,
            });
          }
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
    prepareAndRespond(req, res, next, options, async (signerWallet, signerBinding) => {
      const { principal, requestContext, idempotencyKey } = getMutationContext(req);
      const audit = validateGovernanceAuditInput(req.body);
      const status = await options.governanceReader.getGovernanceStatus();
      if (status.claimsPaused) {
        throw new GatewayError(
          409,
          'CONFLICT',
          'Treasury sweep is unavailable while claims are paused',
        );
      }

      const claimableBalance = await options.governanceReader.getTreasuryClaimableBalance();
      if (claimableBalance <= 0n) {
        throw new GatewayError(409, 'CONFLICT', 'Treasury claimable balance is zero');
      }

      return options.mutationService.prepareAction({
        category: 'treasury_sweep',
        contractMethod: 'claimTreasury',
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
}
