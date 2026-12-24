/** SPDX-License-Identifier: Apache-2.0 */
/** When a recorded protection stops the payments of an order. Each query takes the scope of one order. */

/**
 * A recorded protection stops payments from the moment it is recorded, not from the moment it is mined.
 * A correction stops blocking when its review is final on chain. A dispute never stops blocking here,
 * because only governed resolution can pay after it.
 */
export const REVIEWED = `(p.action='hold_correction' AND EXISTS (SELECT 1 FROM order_v2_commands r
  WHERE r.chain_id=p.chain_id AND r.escrow_address=p.escrow_address AND r.order_key=p.order_key
  AND r.action='resolve_correction' AND r.state='finalized'
  AND r.instruction->'action'->>'correction'=p.instruction->'action'->>'correction'))`;
export const openProtection = (chainId: string, escrow: string, orderKey: string) =>
  `SELECT p.command_id FROM order_v2_commands p
 WHERE p.chain_id=${chainId} AND p.escrow_address=${escrow} AND p.order_key=${orderKey}
 AND p.effect='protect' AND p.state IN ('waiting','sending','submitted','finalized')
 AND NOT ${REVIEWED}
 LIMIT 1`;
export const OPEN_PROTECTION = openProtection('$1', '$2', '$3');

/**
 * The contract refuses every payment of this order now, and nothing that could change that was sent.
 * A payment that is sent then can only use up its nonce.
 */
export const HELD_ON_CHAIN = `SELECT 1 FROM order_v2_commands p
         WHERE p.chain_id=$1 AND p.escrow_address=$2 AND p.order_key=$3 AND p.state='finalized'
         AND (p.action='protect_dispute' OR (p.action='hold_correction' AND NOT EXISTS (
          SELECT 1 FROM order_v2_commands r
          WHERE r.chain_id=p.chain_id AND r.escrow_address=p.escrow_address AND r.order_key=p.order_key
          AND r.action='resolve_correction' AND r.state IN ('sending','submitted','finalized')
          AND r.instruction->'action'->>'correction'=p.instruction->'action'->>'correction')))
         LIMIT 1`;
