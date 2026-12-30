/** SPDX-License-Identifier: Apache-2.0 */
import { Transaction } from 'ethers';
import type { OrderInstructionV2, OrderOracleActionV2 } from '@agroasys/sdk';
import { pool } from '../database/connection';
import { withSignerOf } from '../database/oracle-dispatch-reservation';
import type { ErrorType, TriggerStatus } from '../types/trigger';
import type { OrderTrigger } from './order-trigger';

export async function latestOrderTrigger(actionKey: string): Promise<OrderTrigger | null> {
  const { rows } = await pool.query<OrderTrigger>(
    // A rejected row can be a request that was cancelled before it arrived. It says nothing about the others.
    `SELECT * FROM oracle_triggers WHERE action_key=$1 AND order_action IS NOT NULL
     ORDER BY (status='REJECTED'), id DESC LIMIT 1`,
    [actionKey],
  );
  return rows[0] ?? null;
}

export async function orderTriggerByKey(idempotencyKey: string): Promise<OrderTrigger | null> {
  const { rows } = await pool.query<OrderTrigger>(
    'SELECT * FROM oracle_triggers WHERE idempotency_key=$1 AND order_action IS NOT NULL',
    [idempotencyKey],
  );
  return rows[0] ?? null;
}

export async function insertOrderTrigger(input: {
  actionKey: string;
  requestId: string;
  requestHash: string | null;
  instruction: OrderInstructionV2<OrderOracleActionV2>;
  digest: string;
  status: TriggerStatus;
}): Promise<OrderTrigger> {
  const { binding, action } = input.instruction;
  const { rows } = await pool.query<OrderTrigger>(
    `INSERT INTO oracle_triggers(action_key,request_id,idempotency_key,trade_id,trigger_type,request_hash,
       status,funded_binding,order_action,order_instruction_digest)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10) RETURNING *`,
    [
      input.actionKey,
      input.requestId,
      `${input.actionKey}:${input.requestId}`,
      binding.orderKey,
      `ORDER_V2_${action.type.toUpperCase()}`,
      input.requestHash,
      input.status,
      JSON.stringify(binding),
      JSON.stringify(action),
      input.digest,
    ],
  );
  return rows[0];
}

/**
 * Stores the signed bytes with their hash, before any broadcast. The earlier payment whose nonce it uses can
 * become final while this one is being signed. Then this one can never run, so it is not stored.
 */
export async function recordSigned(
  idempotencyKey: string,
  { hash, raw }: { hash: string; raw: string },
): Promise<void> {
  const stored = await withSignerOf(idempotencyKey, (client) =>
    client.query(
      `UPDATE oracle_triggers mine SET status='SUBMITTED',tx_hash=$2,order_signed_transaction=$3,
         dispatch_nonce=$4,submitted_at=NOW(),updated_at=NOW()
       WHERE idempotency_key=$1 AND dispatch_started_at IS NOT NULL AND tx_hash IS NULL
         AND status='EXECUTING' AND NOT EXISTS (SELECT 1 FROM oracle_triggers final
           WHERE final.dispatch_signer_scope=mine.dispatch_signer_scope AND final.dispatch_nonce=$4
           AND final.dispatch_finality_evidence IS NOT NULL)`,
      [idempotencyKey, hash, raw, Transaction.from(raw).nonce],
    ),
  );
  if (stored.rowCount !== 1) throw new Error('The order instruction has no open dispatch');
}

/** Whether the managed signer was already asked for this nonce. It never signs for the same nonce again. */
export async function isNonceSigned(signerScope: string, nonce: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    'SELECT 1 FROM oracle_triggers WHERE dispatch_signer_scope=$1 AND signing_transaction_nonce=$2',
    [signerScope, nonce],
  );
  return rowCount === 1;
}

/** Records why an instruction was not sent. It never touches a row that may have reached the signer. */
export async function recordUnsent(
  idempotencyKey: string,
  status: TriggerStatus.FAILED | TriggerStatus.REJECTED,
  reason: string,
  errorType: ErrorType,
): Promise<OrderTrigger> {
  const { rows } = await pool.query<OrderTrigger>(
    `UPDATE oracle_triggers SET status=$2,last_error=$3,error_type=$4,attempt_count=attempt_count+1,
       updated_at=NOW()
     WHERE idempotency_key=$1 AND dispatch_started_at IS NULL RETURNING *`,
    [idempotencyKey, status, reason, errorType],
  );
  if (!rows[0]) throw new Error('The order instruction was already dispatched');
  return rows[0];
}
