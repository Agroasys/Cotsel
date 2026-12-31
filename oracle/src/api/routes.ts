import { rateLimit } from 'express-rate-limit';
import { oracleRateLimitPolicy } from '../httpSecurity';
import { serviceVersion } from '@agroasys/shared-edge';
import { readNotificationBacklog } from '@agroasys/notifications';
import { Router, Request, Response, NextFunction } from 'express';
import { authMiddleware, hmacMiddleware } from '../middleware/middleware';
import type { ReadinessResult } from '@agroasys/shared-edge';
import { OracleController } from './controller';

function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createRouter(
  controller: OracleController,
  readinessCheck?: () => Promise<ReadinessResult>,
  notifications?: Parameters<typeof readNotificationBacklog>[1],
): Router {
  const router = Router();

  // Keep this metadata read bounded even when the router is mounted separately.
  // The bootstrap's shared Redis-backed limiter still applies to all routes.
  const versionPolicy = oracleRateLimitPolicy({ path: '/version' })!;
  const versionLimiter = rateLimit({
    windowMs: versionPolicy.burst.windowSeconds * 1000,
    limit: versionPolicy.burst.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  router.get('/version', versionLimiter, authMiddleware, hmacMiddleware, (_req, res) =>
    res.status(200).json(serviceVersion('oracle')),
  );

  router.get('/health', (_req, res) => {
    res.json({
      success: true,
      service: 'oracle',
      status: 'ok',
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (_req, res) => {
    try {
      const result = readinessCheck ? await readinessCheck() : { ready: true, dependencies: [] };

      res.status(result.ready ? 200 : 503).json({
        success: result.ready,
        service: 'oracle',
        ready: result.ready,
        dependencies: result.dependencies,
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        success: false,
        service: 'oracle',
        ready: false,
        error: 'Dependencies not ready',
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Keep dashboard reads separate from settlement commands on standalone mounts.
  const readPolicy = oracleRateLimitPolicy({ path: '/notifications' })!;
  const operatorReadLimiter = rateLimit({
    windowMs: readPolicy.burst.windowSeconds * 1000,
    limit: readPolicy.burst.limit,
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
    '/notifications',
    operatorReadLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler(async (req, res) => {
      if (!notifications) {
        res.status(503).json({ error: 'notification_backlog_unavailable' });
        return;
      }
      const { searchParams } = new URL(req.originalUrl, 'http://oracle.internal');
      const served = await readNotificationBacklog('oracle', notifications, searchParams);
      res.status(served.status).json(served.body);
    }),
  );

  router.get(
    '/triggers',
    operatorReadLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.listTriggers(req, res)),
  );

  router.post(
    '/release-stage1',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.releaseStage1(req, res)),
  );

  router.post(
    '/confirm-arrival',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmArrival(req, res)),
  );

  router.post(
    '/confirm-inspection-available/standard',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmInspectionAvailableStandard(req, res)),
  );

  router.post(
    '/confirm-inspection-available/packaged-local',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmInspectionAvailablePackagedLocal(req, res)),
  );

  router.post(
    '/finalize-after-inspection-acceptance',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.finalizeAfterInspectionAcceptance(req, res)),
  );

  router.post(
    '/finalize-trade',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.finalizeTrade(req, res)),
  );

  router.post(
    '/redrive',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.redriveTrigger(req, res)),
  );

  router.post(
    '/approve',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.approveTrigger(req, res)),
  );

  router.post(
    '/reject',
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.rejectTrigger(req, res)),
  );

  return router;
}
