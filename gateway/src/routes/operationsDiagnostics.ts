/** SPDX-License-Identifier: Apache-2.0 */
import type { Router } from 'express';
import type { OperationsDiagnosticsReader } from '../core/operationsDiagnosticsService';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import { parsePageQuery } from './queryIntegers';

/** Mounted behind the existing /operations authentication and operator-read boundary. */
export function registerOperationsDiagnosticRoutes(
  router: Router,
  reader?: OperationsDiagnosticsReader,
): void {
  const requireReader = () => {
    if (!reader)
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Operations diagnostics are not configured',
      );
    return reader;
  };
  router.get('/operations/diagnostics', async (_req, res, next) => {
    try {
      res.status(200).json(successResponse(await requireReader().getDiagnostics()));
    } catch (error) {
      next(error);
    }
  });
  router.get('/operations/gasless-relayer/attempts', async (req, res, next) => {
    try {
      const { limit, offset } = parsePageQuery(req.query);
      const handoffId = req.query.handoffId;
      if (
        handoffId !== undefined &&
        (typeof handoffId !== 'string' || !handoffId.trim() || handoffId.length > 200)
      )
        throw new GatewayError(400, 'VALIDATION_ERROR', 'Invalid handoffId');
      res.status(200).json(
        successResponse(
          await requireReader().listRelayerAttempts({
            limit,
            offset,
            ...(handoffId ? { handoffId: String(handoffId).trim() } : {}),
          }),
        ),
      );
    } catch (error) {
      next(error);
    }
  });
}
