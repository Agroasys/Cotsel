import { rateLimit } from 'express-rate-limit';
import { oracleRateLimitPolicy } from '../httpSecurity';
import { serviceVersion } from '@agroasys/shared-edge';
import { Router, Request, Response, NextFunction } from 'express';
import { authMiddleware, hmacMiddleware } from '../middleware/middleware';
import type { ReadinessResult } from '@agroasys/shared-edge';
import { OracleController } from './controller';
import { OrderActionController } from '../order-v2/order-routes';

function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createRouter(
  controller: OracleController,
  readinessCheck?: () => Promise<ReadinessResult>,
  orderActions: OrderActionController = new OrderActionController(null),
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

  // Order instructions move money, so they stay bounded in this process as well.
  const orderPolicy = oracleRateLimitPolicy({ path: '/order-v2/actions' })!;
  const orderLimiter = rateLimit({
    windowMs: orderPolicy.sustained.windowSeconds * 1000,
    limit: orderPolicy.sustained.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });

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

  // Match the shared mutation budget on standalone mounts. Switching endpoints
  // must not reset the burst allowance before authentication and nonce checks.
  const mutationPolicy = oracleRateLimitPolicy({ path: '/finalize-trade' })!;
  const mutationLimiter = rateLimit({
    windowMs: mutationPolicy.burst.windowSeconds * 1000,
    limit: mutationPolicy.burst.limit,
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
    '/triggers',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.listTriggers(req, res)),
  );

  router.post(
    '/release-stage1',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.releaseStage1(req, res)),
  );

  router.post(
    '/confirm-arrival',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmArrival(req, res)),
  );

  router.post(
    '/confirm-inspection-available/standard',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmInspectionAvailableStandard(req, res)),
  );

  router.post(
    '/confirm-inspection-available/packaged-local',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.confirmInspectionAvailablePackagedLocal(req, res)),
  );

  router.post(
    '/finalize-after-inspection-acceptance',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.finalizeAfterInspectionAcceptance(req, res)),
  );

  router.post(
    '/finalize-trade',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.finalizeTrade(req, res)),
  );

  router.post(
    '/redrive',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.redriveTrigger(req, res)),
  );

  router.post(
    '/order-v2/actions',
    orderLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => orderActions.execute(req, res)),
  );

  router.post(
    '/order-v2/actions/status',
    orderLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => orderActions.observe(req, res)),
  );

  router.post(
    '/order-v2/actions/cancel',
    orderLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => orderActions.cancel(req, res)),
  );

  router.post(
    '/approve',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.approveTrigger(req, res)),
  );

  router.post(
    '/reject',
    mutationLimiter,
    authMiddleware,
    hmacMiddleware,
    asyncHandler((req, res) => controller.rejectTrigger(req, res)),
  );

  return router;
}
