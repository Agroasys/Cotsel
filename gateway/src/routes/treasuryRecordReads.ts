/** SPDX-License-Identifier: Apache-2.0 */
import type { Router } from 'express';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';
import type { TreasuryRouterOptions } from './treasury';
import { parsePositiveInt } from './treasuryRequest';

/** Reads of one treasury record. The caller mounts the treasury read guard before these routes. */
export function registerTreasuryRecordReads(
  router: Router,
  options: Pick<TreasuryRouterOptions, 'treasuryWorkflowService' | 'treasuryHistory'>,
) {
  router.get('/treasury/sweep-batches/:batchId/trace', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getSweepBatchTrace(
        parsePositiveInt(req.params.batchId, 'batchId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  router.get('/treasury/entries/:entryId/accounting', async (req, res, next) => {
    try {
      const result = await options.treasuryWorkflowService.getEntryAccounting(
        parsePositiveInt(req.params.entryId, 'entryId'),
        req.requestContext,
      );

      res.status(200).json(successResponse(result));
    } catch (error) {
      next(error);
    }
  });

  for (const { path, scope } of [
    { path: '/treasury/entries/:recordId/history', scope: 'entry' },
    { path: '/treasury/sweep-batches/:recordId/history', scope: 'batch' },
  ] as const) {
    router.get(path, async (req, res, next) => {
      try {
        if (!options.treasuryHistory) {
          throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Treasury history is not configured');
        }
        const recordId = parsePositiveInt(req.params.recordId, 'recordId');
        const history = await options.treasuryHistory.read(scope, recordId, req.requestContext);
        res.status(200).json(successResponse(history));
      } catch (error) {
        next(error);
      }
    });
  }
}
