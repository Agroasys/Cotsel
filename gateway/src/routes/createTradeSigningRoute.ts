/** SPDX-License-Identifier: Apache-2.0 */
import type { Request, Router } from 'express';
import type { CreateTradeCommandStore } from '../core/createTradeCommandStore';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';

export function getServiceApiKeyId(req: Request): string | null {
  return req.serviceAuth?.apiKeyId ?? null;
}

/** Lets the owner replace an expired authorization that this Gateway accepted but never signed. */
export function registerCreateTradeSigningRoute(
  router: Router,
  commands: Pick<CreateTradeCommandStore, 'neverSigned'> | null | undefined,
): void {
  router.get('/settlement/handoffs/:handoffId/create-trade-signing', async (req, res, next) => {
    try {
      const { handoffId } = req.params;
      const owner = getServiceApiKeyId(req);
      if (!owner || !commands) {
        throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'Signing history is unavailable');
      }
      const neverSigned = await commands.neverSigned(handoffId, owner);
      if (neverSigned === null) throw new GatewayError(404, 'NOT_FOUND', 'Handoff not found');
      res.status(200).json(successResponse({ handoffId, neverSigned }));
    } catch (error) {
      next(error);
    }
  });
}
