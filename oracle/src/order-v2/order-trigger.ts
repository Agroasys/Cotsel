/** SPDX-License-Identifier: Apache-2.0 */
import {
  hashOrderInstructionV2,
  parseOrderOracleInstructionV2,
  type OrderInstructionV2,
  type OrderOracleActionV2,
} from '@agroasys/sdk';
import type { Trigger } from '../types/trigger';

/** A row of `oracle_triggers` that belongs to order escrow V2. */
export type OrderTrigger = Omit<Trigger, 'trigger_type' | 'funded_binding'> & {
  trigger_type: string;
  funded_binding: unknown;
  order_action: unknown;
  order_instruction_digest: string;
  order_signed_transaction: string | null;
  displaced_by: string | null;
  /** Set once the managed signer was asked. It never signs a second transaction for the same nonce. */
  signing_request_id?: string | null;
  dispatch_finality_evidence?: { receiptStatus?: number } | null;
};

export function isOrderTrigger(row: object): row is OrderTrigger {
  return 'order_action' in row && Boolean(row.order_action);
}

/** Reads the stored instruction back and refuses it if it no longer matches its own digest. */
export function storedInstruction(row: OrderTrigger): OrderInstructionV2<OrderOracleActionV2> {
  const instruction = parseOrderOracleInstructionV2({
    binding: row.funded_binding,
    action: row.order_action,
  });
  if (
    hashOrderInstructionV2(instruction) !== row.order_instruction_digest ||
    instruction.binding.orderKey !== row.trade_id
  )
    throw new Error('The stored order instruction differs from its digest');
  return instruction;
}
