/** SPDX-License-Identifier: Apache-2.0 */
import { createServiceAuthHeaders } from '@agroasys/sdk';
import type { OrderPaymentPermitConfig } from '../types';
import { ValidationError } from '../utils/errors';
import type { OrderTrigger } from './order-trigger';

const PATH = '/api/dashboard-gateway/v1/settlement/order-v2/payment-permits';
/** Short, because the lock of the order action is held while this question is open. */
const TIMEOUT_MS = 5_000;

/**
 * Throws unless the Gateway says that this payment may be sent now. Only the Gateway knows every dispute.
 * `signed` says that the payment already has its signature and its nonce, so newer facts come too late for it.
 */
export type RequirePaymentPermit = (
  row: Pick<OrderTrigger, 'request_id' | 'order_instruction_digest'>,
  signed: boolean,
) => Promise<void>;

const refused = (reason: string) => new ValidationError(`The payment was not sent: ${reason}`);

export function createPaymentPermitClient(
  config: OrderPaymentPermitConfig | undefined,
  fetchImpl: typeof fetch = fetch,
): RequirePaymentPermit {
  return async ({ request_id: requestId, order_instruction_digest: instructionDigest }, signed) => {
    if (!config) throw refused('no Gateway is configured that can allow it');
    const body = JSON.stringify({ requestId, instructionDigest, signed });
    let allowed: unknown;
    try {
      const response = await fetchImpl(`${config.gatewayUrl}${PATH}`, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          ...createServiceAuthHeaders({
            apiKey: config.apiKey,
            apiSecret: config.apiSecret,
            method: 'POST',
            path: PATH,
            body,
          }),
        },
      });
      const answer = (await response.json()) as { data?: { allowed?: unknown } } | null;
      allowed = response.ok ? answer?.data?.allowed : undefined;
    } catch {
      allowed = undefined;
    }
    if (allowed === false)
      throw refused('a dispute, a correction, newer facts or a stop is recorded');
    if (allowed !== true) throw refused('the Gateway gave no clear answer');
  };
}
