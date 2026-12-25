/** SPDX-License-Identifier: Apache-2.0 */
import { orderEventNameV2 } from '@agroasys/sdk';
import {
  endDispatchesWithSameNonce,
  resolveSignerDispatch,
  updateTrigger,
} from '../database/queries';
import { ErrorType, TriggerStatus } from '../types/trigger';
import { Logger } from '../utils/logger';
import type { OrderEscrowClient } from './order-escrow-client';
import { storedInstruction, type OrderTrigger } from './order-trigger';

export interface OrderEventReader {
  findOrderEvent(input: {
    chainId: string;
    escrowAddress: string;
    orderKey: string;
    transactionHash: string;
    eventName: string;
  }): Promise<{ id: string; blockNumber: number; blockHash: string } | null>;
}

/**
 * Ends one submitted instruction from finalized evidence only. Throws while the evidence is incomplete,
 * and the worker then tries again later.
 */
export async function confirmOrderTrigger(
  row: OrderTrigger,
  client: OrderEscrowClient,
  indexer: OrderEventReader,
): Promise<void> {
  if (!row.tx_hash || !row.dispatch_signer_scope)
    throw new Error('The submitted order instruction has no original transaction');
  const instruction = storedInstruction(row);
  const finality = await client.verifyExecution(
    instruction,
    row.dispatch_signer_scope,
    row.tx_hash,
  );
  const observed = {
    block_number: BigInt(finality.blockNumber),
    confirmation_stage: 'FINALIZED' as const,
    confirmation_stage_at: new Date(),
  };
  if (finality.receiptStatus === 0) {
    await resolveSignerDispatch(row.idempotency_key, finality);
    await endDispatchesWithSameNonce(row.idempotency_key);
    await updateTrigger(row.idempotency_key, {
      ...observed,
      status: TriggerStatus.TERMINAL_FAILURE,
      error_type: ErrorType.CONTRACT,
      last_error: 'The transaction is final and reverted. It changed nothing.',
    });
    Logger.audit('ORDER_INSTRUCTION_REVERTED', row.trade_id, { actionKey: row.action_key });
    return;
  }

  const { binding, action } = instruction;
  const event = await indexer.findOrderEvent({
    chainId: binding.chainId,
    escrowAddress: binding.escrowAddress,
    orderKey: binding.orderKey,
    transactionHash: row.tx_hash,
    eventName: orderEventNameV2[action.type],
  });
  if (
    event?.blockNumber !== finality.blockNumber ||
    event.blockHash.toLowerCase() !== finality.blockHash
  )
    throw new Error('The indexer has not reported this order event yet');
  await resolveSignerDispatch(row.idempotency_key, finality);
  await endDispatchesWithSameNonce(row.idempotency_key);
  const now = new Date();
  await updateTrigger(row.idempotency_key, {
    ...observed,
    status: TriggerStatus.CONFIRMED,
    indexer_confirmed: true,
    indexer_confirmed_at: now,
    indexer_event_id: event.id,
    on_chain_verified: true,
    on_chain_verified_at: now,
    confirmed_at: now,
  });
  Logger.audit('ORDER_INSTRUCTION_FINALIZED', row.trade_id, { actionKey: row.action_key });
}
