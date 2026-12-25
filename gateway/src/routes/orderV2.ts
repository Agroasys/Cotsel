/** SPDX-License-Identifier: Apache-2.0 */
import { Router, type Request, type RequestHandler } from 'express';
import {
  HELD_ORDER_EXECUTION,
  OrderExecutionHeldError,
  type OrderExecutionGate,
} from '@agroasys/sdk';
import type { OrderCommandService } from '../core/orderV2/orderCommandService';
import { GatewayError } from '../errors';
import { successResponse } from '../responses';

function body(req: Request, fields: readonly string[]): Record<string, unknown> {
  const value: unknown = req.body;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayError(400, 'VALIDATION_ERROR', 'The body must be an object');
  const unexpected = Object.keys(value).filter((key) => !fields.includes(key));
  if (unexpected.length)
    throw new GatewayError(400, 'VALIDATION_ERROR', 'The body has unexpected fields', {
      unexpected,
    });
  return value as Record<string, unknown>;
}

function operationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(value))
    throw new GatewayError(400, 'VALIDATION_ERROR', 'operationId is invalid');
  return value;
}

function commandId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value))
    throw new GatewayError(404, 'NOT_FOUND', 'The order instruction does not exist');
  return value;
}

const ORDER_PAYMENT_PERMITS_PATH = '/settlement/order-v2/payment-permits';

/** The key of the Oracle can ask for payment permits and nothing else. */
export function limitOracleKeyToPermits(oracleServiceId: string | undefined): RequestHandler {
  return (req, _res, next) => {
    const permitted = `${req.baseUrl}${req.path}`.endsWith(ORDER_PAYMENT_PERMITS_PATH);
    next(
      oracleServiceId && req.serviceAuth?.apiKeyId === oracleServiceId && !permitted
        ? new GatewayError(403, 'FORBIDDEN', 'This service key can only ask for payment permits')
        : undefined,
    );
  };
}

/**
 * The version 2 boundary for the owning service. The settlement router authenticates it first. With the held gate, or without a configured deployment,
 * every route refuses before it reads the request.
 */
export function createOrderV2Router(options: {
  service: OrderCommandService | null;
  gate?: OrderExecutionGate;
  /** Without it nobody can get a payment permit, so the Oracle sends no payment. */
  oracleServiceId?: string;
}): Router {
  const { service, gate = HELD_ORDER_EXECUTION, oracleServiceId } = options;
  const router = Router();
  const answer =
    (work: (orders: OrderCommandService, owner: string, req: Request) => Promise<unknown>) =>
    async (...[req, res, next]: Parameters<RequestHandler>): Promise<void> => {
      try {
        gate.assertEnabled('every order instruction');
        const owner = req.serviceAuth?.apiKeyId;
        if (!owner) throw new GatewayError(401, 'AUTH_REQUIRED', 'A service identity is required');
        if (!service)
          throw new GatewayError(503, 'UPSTREAM_UNAVAILABLE', 'No order escrow is configured');
        res.status(200).json(successResponse(await work(service, owner, req)));
      } catch (error) {
        next(
          error instanceof OrderExecutionHeldError
            ? new GatewayError(409, 'CONFLICT', error.message, { reason: error.code })
            : error,
        );
      }
    };

  router.post(
    '/settlement/order-v2/fundings',
    answer((orders, owner, req) => {
      const given = body(req, ['operationId', 'request']);
      return orders.fund(owner, operationId(given.operationId), given.request);
    }),
  );
  router.post(
    '/settlement/order-v2/instructions',
    answer((orders, owner, req) => {
      const given = body(req, ['operationId', 'instruction']);
      return orders.instruct(owner, operationId(given.operationId), given.instruction);
    }),
  );
  router.post(
    '/settlement/order-v2/commands/:commandId/refresh',
    answer((orders, owner, req) => orders.refresh(owner, commandId(req.params.commandId))),
  );
  router.post(
    '/settlement/order-v2/instructions/withdraw',
    answer((orders, owner, req) => {
      const given = body(req, ['operationId', 'instruction']);
      return orders.withdraw(owner, operationId(given.operationId), given.instruction);
    }),
  );
  router.post(
    '/settlement/order-v2/order-state',
    answer((orders, owner, req) => {
      const { binding, settlementTransactionHash: hash } = body(req, [
        'binding',
        'settlementTransactionHash',
      ]);
      if (hash !== undefined && (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash)))
        throw new GatewayError(400, 'VALIDATION_ERROR', 'settlementTransactionHash is invalid');
      return orders.orderState(owner, binding, hash);
    }),
  );
  router.post(
    ORDER_PAYMENT_PERMITS_PATH,
    answer(async (orders, owner, req) => {
      if (owner !== oracleServiceId)
        throw new GatewayError(403, 'FORBIDDEN', 'Only the Oracle can ask for a payment permit');
      const { requestId, instructionDigest, signed } = body(req, [
        'requestId',
        'instructionDigest',
        'signed',
      ]);
      if (typeof instructionDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(instructionDigest))
        throw new GatewayError(400, 'VALIDATION_ERROR', 'instructionDigest is invalid');
      if (typeof signed !== 'boolean')
        throw new GatewayError(400, 'VALIDATION_ERROR', 'signed is invalid');
      return { allowed: await orders.mayPay(operationId(requestId), instructionDigest, signed) };
    }),
  );
  return router;
}
