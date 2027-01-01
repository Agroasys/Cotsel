/** SPDX-License-Identifier: Apache-2.0 */
import type { Request, Response } from 'express';
import {
  HttpError,
  optionalEnum,
  optionalInteger,
  optionalNullableString,
  requireInteger,
  requireObject,
  requireString,
  success,
} from '@agroasys/shared-http';
import { createSettlementProvider } from '../core/settlementProvider';
import { createOrderV2Rail } from '../core/orderV2Accounting';
import {
  ORDER_V2_RESOLUTION_ACTIONS,
  ORDER_V2_RESOLUTION_FINDINGS,
} from '../core/orderV2ResolutionPolicy';
import { OrderV2ResolutionService } from '../core/orderV2Resolutions';
import { createOrderV2SweepVerifier } from '../core/sweepExecutionMatcher';
import { listOrderV2Exceptions } from '../database/queries';
import { actorFor } from './actorBinding';
import { sendMappedError } from './errorMapping';

const DECISIONS = ['APPROVED', 'REJECTED'] as const;

function createService(): OrderV2ResolutionService {
  const rail = createOrderV2Rail(createSettlementProvider());
  if (!rail)
    throw new HttpError(409, 'OrderV2NotConfigured', 'This Treasury has no order escrow V2');
  return new OrderV2ResolutionService(rail.reader, createOrderV2SweepVerifier());
}

function readComponents(value: unknown) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value))
    throw new HttpError(400, 'ValidationError', 'components must be a list');
  return value.map((item, index) => {
    const part = requireObject<Record<string, unknown>>(item, `components[${index}]`);
    return {
      componentType: requireString(part.componentType, `components[${index}].componentType`),
      amountRaw: requireString(part.amountRaw, `components[${index}].amountRaw`),
    };
  });
}

/** Exceptions of order escrow V2: what is open, what was proposed, and what another person decided. */
export class OrderV2ResolutionsController {
  /** One for the life of the process: it holds the connections to the chain. */
  private resolutions: OrderV2ResolutionService | undefined;

  private service(): OrderV2ResolutionService {
    return (this.resolutions ??= createService());
  }

  async list(req: Request, res: Response): Promise<void> {
    try {
      const exceptions = await listOrderV2Exceptions({
        limit: optionalInteger(req.query.limit, 'limit', { min: 1, max: 200 }) ?? 50,
        offset: optionalInteger(req.query.offset, 'offset', { min: 0 }) ?? 0,
      });
      res.status(200).json(success(exceptions));
    } catch (error) {
      sendMappedError(req, res, error, 'Failed to list order escrow V2 exceptions');
    }
  }

  async propose(req: Request, res: Response): Promise<void> {
    try {
      const body = requireObject<Record<string, unknown>>(req.body, 'body');
      const action = optionalEnum(body.action, ORDER_V2_RESOLUTION_ACTIONS, 'action');
      if (!action) throw new HttpError(400, 'ValidationError', 'action is required');
      const resolution = await this.service().propose({
        feeEventId: requireInteger(req.params.feeEventId, 'feeEventId', { min: 1 }),
        action,
        finding: optionalEnum(body.finding, ORDER_V2_RESOLUTION_FINDINGS, 'finding') ?? null,
        components: readComponents(body.components),
        reason: requireString(body.reason, 'reason'),
        evidenceReference: requireString(body.evidenceReference, 'evidenceReference'),
        actor: actorFor(req, body.actor as string | undefined),
      });
      res.status(201).json(success(resolution));
    } catch (error) {
      sendMappedError(req, res, error, 'Failed to propose an order escrow V2 resolution');
    }
  }

  async decide(req: Request, res: Response): Promise<void> {
    try {
      const body = requireObject<Record<string, unknown>>(req.body, 'body');
      const decision = optionalEnum(body.decision, DECISIONS, 'decision');
      if (!decision) throw new HttpError(400, 'ValidationError', 'decision is required');
      const resolution = await this.service().decide({
        resolutionId: requireInteger(req.params.resolutionId, 'resolutionId', { min: 1 }),
        decision,
        actor: actorFor(req, body.actor as string | undefined),
        note: optionalNullableString(body.note, 'note') ?? null,
      });
      res.status(200).json(success(resolution));
    } catch (error) {
      sendMappedError(req, res, error, 'Failed to decide an order escrow V2 resolution');
    }
  }
}
