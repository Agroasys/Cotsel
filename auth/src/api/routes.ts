/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { serviceVersion } from '@agroasys/shared-edge';
import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { SessionController } from './controller';
import { AdminController } from './adminController';
import type {
  DecideAuthorityChangeBody,
  ProposeAuthorityChangeBody,
} from './adminAuthorityController';
import { createSessionMiddleware } from '../middleware/middleware';
import { SessionService } from '../core/sessionService';

function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createRouter(
  sessionController: SessionController,
  sessionService: SessionService,
  options?: {
    readinessCheck?: () => Promise<void>;
    trustedSessionExchangeMiddleware?: RequestHandler;
    adminController?: AdminController;
    adminControlMiddleware?: RequestHandler;
  },
): Router {
  const router = Router();
  const sessionMiddleware = createSessionMiddleware((id) => sessionService.resolve(id));

  router.get('/version', (_req, res) => res.status(200).json(serviceVersion('auth')));

  router.get('/health', (_req, res) => {
    res.json({
      success: true,
      service: 'auth',
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (_req, res) => {
    try {
      if (!options?.readinessCheck) {
        throw new Error('Readiness check is not configured');
      }
      await options.readinessCheck();
      res.json({
        success: true,
        service: 'auth',
        ready: true,
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        success: false,
        service: 'auth',
        ready: false,
        error: 'Dependencies not ready',
        timestamp: new Date().toISOString(),
      });
    }
  });

  if (options?.trustedSessionExchangeMiddleware) {
    router.post(
      '/session/exchange/agroasys',
      options.trustedSessionExchangeMiddleware,
      asyncHandler((req, res) =>
        sessionController.exchangeTrustedSession(
          req as Request<
            unknown,
            unknown,
            {
              accountId?: string;
              role?: import('../types').UserRole;
              orgId?: string | null;
              email?: string | null;
              walletAddress?: string | null;
              ttlSeconds?: number;
            }
          >,
          res,
        ),
      ),
    );
  }

  if (options?.adminController && options.adminControlMiddleware) {
    router.get(
      '/admin/profiles',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.listAuthorityProfiles(
          req as Request<
            Record<string, never>,
            unknown,
            unknown,
            { limit?: string; accountId?: string }
          >,
          res,
        ),
      ),
    );

    router.get(
      '/admin/audit-events',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.listAuditEvents(
          req as Request<
            Record<string, never>,
            unknown,
            unknown,
            { limit?: string; accountId?: string }
          >,
          res,
        ),
      ),
    );

    router.get(
      '/admin/signers',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.signers.list(
          req as Request<
            Record<string, never>,
            unknown,
            unknown,
            { limit?: string; accountId?: string; active?: string }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/signers/propose',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.signers.propose(
          req as Request<
            Record<string, never>,
            unknown,
            {
              accountId?: string;
              walletAddress?: string;
              actionClass?: import('../types').OperatorSignerActionClass;
              environment?: string;
              custodianName?: string;
              approvalTicket?: string;
              notes?: string | null;
              reason?: string;
            }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/signers/approve',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.signers.approve(
          req as Request<
            Record<string, never>,
            unknown,
            { bindingId?: string; evidenceDigest?: string; reason?: string }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/signers/revoke',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.signers.revoke(
          req as Request<Record<string, never>, unknown, { bindingId?: string; reason?: string }>,
          res,
        ),
      ),
    );

    router.get(
      '/admin/authority-changes',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.authority.list(
          req as Request<
            Record<string, never>,
            unknown,
            unknown,
            { limit?: string; accountId?: string; state?: string }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/authority-changes/propose',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.authority.propose(
          req as Request<Record<string, never>, unknown, ProposeAuthorityChangeBody>,
          res,
        ),
      ),
    );

    router.post(
      '/admin/authority-changes/approve',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.authority.approve(
          req as Request<Record<string, never>, unknown, DecideAuthorityChangeBody>,
          res,
        ),
      ),
    );

    router.post(
      '/admin/authority-changes/cancel',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.authority.cancel(
          req as Request<Record<string, never>, unknown, DecideAuthorityChangeBody>,
          res,
        ),
      ),
    );

    router.post(
      '/admin/profiles/provision',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.provision(
          req as Request<
            Record<string, never>,
            unknown,
            {
              accountId?: string;
              role?: import('../types').UserRole;
              orgId?: string | null;
              email?: string | null;
              walletAddress?: string | null;
              reason?: string;
            }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/profiles/deactivate',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.deactivate(
          req as Request<Record<string, never>, unknown, { accountId?: string; reason?: string }>,
          res,
        ),
      ),
    );

    router.post(
      '/admin/break-glass/grant',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.grantBreakGlass(
          req as Request<
            Record<string, never>,
            unknown,
            {
              accountId?: string;
              orgId?: string | null;
              email?: string | null;
              walletAddress?: string | null;
              reason?: string;
              ttlSeconds?: number;
              baseRole?: Exclude<import('../types').UserRole, 'admin'>;
              operatorAuthentication?: unknown;
            }
          >,
          res,
        ),
      ),
    );

    router.post(
      '/admin/break-glass/revoke',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.revokeBreakGlass(
          req as Request<Record<string, never>, unknown, { accountId?: string; reason?: string }>,
          res,
        ),
      ),
    );

    router.post(
      '/admin/break-glass/review',
      options.adminControlMiddleware,
      asyncHandler((req, res) =>
        options.adminController!.reviewBreakGlass(
          req as Request<Record<string, never>, unknown, { accountId?: string; reason?: string }>,
          res,
        ),
      ),
    );
  }

  router.get('/session', asyncHandler(sessionMiddleware), (req, res) =>
    sessionController.getSession(req, res),
  );

  router.post(
    '/session/refresh',
    asyncHandler(sessionMiddleware),
    asyncHandler((req, res) => sessionController.refresh(req, res)),
  );

  router.post(
    '/session/revoke',
    asyncHandler(sessionMiddleware),
    asyncHandler((req, res) => sessionController.revoke(req, res)),
  );

  return router;
}
