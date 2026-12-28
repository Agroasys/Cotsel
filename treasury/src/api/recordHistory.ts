/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { RequestHandler } from 'express';
import { failure, requireInteger, success } from '@agroasys/shared-http';
import type { TreasuryHistoryScope } from '../database/queries';
import { sendMappedError } from './errorMapping';

export function recordHistoryHandler(scope: TreasuryHistoryScope, param: string): RequestHandler {
  return async (req, res) => {
    try {
      const recordId = requireInteger(req.params[param], param, { min: 1 });
      const { getTreasuryRecordHistory } = await import('../database/queries');
      const history = await getTreasuryRecordHistory(scope, recordId);
      if (!history) {
        res.status(404).json(failure('NotFound', 'Treasury record not found'));
        return;
      }
      res.status(200).json(success(history));
    } catch (error: unknown) {
      sendMappedError(req, res, error, 'Failed to read treasury record history');
    }
  };
}
