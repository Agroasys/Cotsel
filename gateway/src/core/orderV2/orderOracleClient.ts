/** SPDX-License-Identifier: Apache-2.0 */
import type { DownstreamServiceOrchestrator } from '../serviceOrchestrator';
import type { OrderCommand } from './orderCommandRow';

export interface OrderOracleAnswer {
  idempotencyKey: string;
  outcome:
    | 'awaiting_approval'
    | 'rejected'
    | 'unsent'
    | 'unresolved'
    | 'submitted'
    | 'finalized'
    | 'reverted';
  transactionHash: string | null;
  refusal: string | null;
  reason: string | null;
}

/** `declined` means that the Oracle checked the request and stored nothing, so nothing can be sent. */
export type OrderOracleReply =
  | { kind: 'answer'; answer: OrderOracleAnswer }
  | { kind: 'declined'; reason: string }
  | { kind: 'unknown' };

export interface OrderOracleClient {
  /** Sends the instruction, or returns the attempt that already exists. It is safe to repeat. */
  execute(command: OrderCommand): Promise<OrderOracleReply>;
  /** Never sends anything. `unsent` is no proof, because an earlier request can still be at work. */
  observe(command: OrderCommand): Promise<OrderOracleReply>;
  /** Makes sure that no request for this command can run any more, or says that one already did. */
  cancel(command: OrderCommand): Promise<OrderOracleReply>;
}

/** An attempt that ended without effect needs a new request. Repeats keep their request. */
export const oracleRequestId = ({ commandId, endedAttempts }: OrderCommand): string =>
  endedAttempts ? `${commandId}:${endedAttempts}` : commandId;

export function createOrderOracleClient(
  orchestrator: DownstreamServiceOrchestrator,
): OrderOracleClient {
  async function ask(command: OrderCommand, path: string): Promise<OrderOracleReply> {
    const requestId = oracleRequestId(command);
    let status: number;
    let body: { success?: unknown; data?: unknown; message?: unknown };
    try {
      const response = await orchestrator.fetch('oracle', {
        method: 'POST',
        path,
        body: { requestId, instruction: command.instruction },
        readOnly: false,
        authenticated: true,
        operation: `oracle:order-v2:${command.action}`,
        requestContext: { requestId, correlationId: command.commandId },
      });
      status = response.status;
      body = (await response.json()) as typeof body;
    } catch {
      return { kind: 'unknown' };
    }
    if (status === 200 && body.success === true && body.data) {
      const answer = body.data as OrderOracleAnswer;
      // An ended attempt of an earlier command says nothing about this one.
      const foreign =
        !answer.idempotencyKey.endsWith(`:${requestId}`) &&
        ['rejected', 'reverted'].includes(answer.outcome);
      return foreign ? { kind: 'unknown' } : { kind: 'answer', answer };
    }
    // Validation and the held gate run before the Oracle stores or signs anything.
    return status === 400 || status === 409
      ? { kind: 'declined', reason: `The Oracle declined the instruction (${status})` }
      : { kind: 'unknown' };
  }
  return {
    execute: (command) => ask(command, '/api/oracle/order-v2/actions'),
    observe: (command) => ask(command, '/api/oracle/order-v2/actions/status'),
    cancel: (command) => ask(command, '/api/oracle/order-v2/actions/cancel'),
  };
}
