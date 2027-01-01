/** SPDX-License-Identifier: Apache-2.0 */
import {
  readStoredInstruction,
  type OrderCommandEffect,
  type OrderCommandEvidence,
  type OrderCommandState,
  type StoredOrderInstruction,
} from './orderCommand';

export interface OrderCommand {
  commandId: string;
  ownerServiceId: string;
  sourceOperationId: string;
  /** The command that does the work, when this operation asked for the same instruction again. */
  aliasOf: string | null;
  chainId: number;
  escrowAddress: string;
  orderKey: string;
  action: string;
  actionKey: string;
  executor: 'oracle' | 'relayer';
  effect: OrderCommandEffect;
  instruction: StoredOrderInstruction;
  digest: string;
  receivedAtChainTime: number;
  state: OrderCommandState;
  refusal: string | null;
  reason: string | null;
  attemptToken: string | null;
  signerAddress: string | null;
  transactionNonce: number | null;
  transactionHash: string | null;
  /** Attempts that reached the chain and changed nothing, or that can never reach it. */
  earlierHashes: string[];
  /** Attempts that ended without effect, also those that were never signed. */
  endedAttempts: number;
  signedTransaction: string | null;
  evidence: OrderCommandEvidence | null;
}

export type OrderScope = Pick<OrderCommand, 'chainId' | 'escrowAddress' | 'orderKey'>;
export const orderScope = (order: OrderScope) => [
  order.chainId,
  order.escrowAddress,
  order.orderKey,
];

export type OrderCommandRow = Omit<
  OrderCommand,
  'chainId' | 'receivedAtChainTime' | 'transactionNonce'
> & {
  chainId: string;
  receivedAtChainTime: string;
  transactionNonce: string | null;
};

export const ORDER_COMMAND_COLUMNS = `command_id AS "commandId", owner_service_id AS "ownerServiceId",
 source_operation_id AS "sourceOperationId", alias_of AS "aliasOf", chain_id AS "chainId", escrow_address AS "escrowAddress",
 order_key AS "orderKey", action, action_key AS "actionKey", executor, effect, instruction,
 instruction_digest AS digest, received_at_chain_time AS "receivedAtChainTime", state, refusal, reason,
 attempt_token AS "attemptToken", signer_address AS "signerAddress",
 transaction_nonce AS "transactionNonce", transaction_hash AS "transactionHash",
 earlier_hashes AS "earlierHashes", ended_attempts AS "endedAttempts", signed_transaction AS "signedTransaction", evidence`;

export function readOrderCommand(row: OrderCommandRow): OrderCommand {
  return {
    ...row,
    chainId: Number(row.chainId),
    receivedAtChainTime: Number(row.receivedAtChainTime),
    transactionNonce: row.transactionNonce === null ? null : Number(row.transactionNonce),
    instruction: readStoredInstruction(row.instruction),
  };
}
