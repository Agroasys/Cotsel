/** SPDX-License-Identifier: Apache-2.0 */
import type { Request, Response } from 'express';
import { HttpError, requireObject, requireString, timestamp } from '@agroasys/shared-http';
import {
  HELD_ORDER_EXECUTION,
  OrderExecutionHeldError,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import { sendOracleError } from '../api/oracle-errors';
import type { OrderActionResult, OrderActionService } from './order-action-service';

type RequestIdentity = Pick<Request, 'headers' | 'path'>;

export function isOrderInstructionKey(idempotencyKey: string): boolean {
  return idempotencyKey.startsWith('order_v2:');
}

function readRequest(req: Request) {
  const body = requireObject(req.body, 'body');
  const requestId = requireString(body.requestId, 'requestId');
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(requestId))
    throw new HttpError(400, 'BadRequest', 'requestId is invalid');
  return { requestId, instruction: body.instruction, requestHash: req.hmacSignature ?? null };
}

/** The V2 boundary. Without a configured deployment or an open gate it refuses every request. */
export class OrderActionController {
  constructor(
    private readonly service: OrderActionService | null,
    private readonly gate: OrderExecutionGate = HELD_ORDER_EXECUTION,
  ) {}

  execute(req: Request, res: Response): Promise<void> {
    return this.answer(req, res, (service) => service.execute(readRequest(req)));
  }

  observe(req: Request, res: Response): Promise<void> {
    return this.answer(req, res, (service) => service.observe(readRequest(req)));
  }

  cancel(req: Request, res: Response): Promise<void> {
    return this.answer(req, res, (service) => service.cancel(readRequest(req)));
  }

  approve(req: RequestIdentity, res: Response, key: string, actor: string): Promise<void> {
    return this.answer(req, res, (service) => service.approve(key, actor));
  }

  reject(
    req: RequestIdentity,
    res: Response,
    key: string,
    actor: string,
    reason?: string,
  ): Promise<void> {
    return this.answer(req, res, (service) => service.reject(key, actor, reason));
  }

  private async answer(
    req: RequestIdentity,
    res: Response,
    work: (service: OrderActionService) => Promise<OrderActionResult | null>,
  ): Promise<void> {
    try {
      this.gate.assertEnabled('every order action');
      if (!this.service)
        throw new HttpError(503, 'OrderEscrowUnavailable', 'No order escrow V2 is configured');
      res
        .status(200)
        .json({ success: true, data: await work(this.service), timestamp: timestamp() });
    } catch (error: unknown) {
      sendOracleError(
        req,
        res,
        error instanceof OrderExecutionHeldError
          ? new HttpError(409, error.code, error.message)
          : error,
      );
    }
  }
}
