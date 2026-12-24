/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';

/** SQL that is true when a create-trade for the handoff was signed, sent or may have been. */
export function priorExecution(handoffId: 'c.handoff_id' | 'h.handoff_id'): string {
  return `EXISTS (
  SELECT 1 FROM gasless_transaction_outcomes o
  WHERE o.resource_type = 'settlement_handoff' AND o.resource_id = ${handoffId}
    AND o.operation = 'create_trade'
) OR EXISTS (
  SELECT 1 FROM gasless_nonce_reservations n
  WHERE n.resource_type = 'settlement_handoff' AND n.resource_id = ${handoffId}
    AND n.operation = 'create_trade' AND n.reservation_status IN ('signing', 'signed')
)`;
}

/**
 * True only when this Gateway never began to sign for the handoff and its authorization has ended.
 * Anything leased, signed, sent or unknown answers false. An attempt that stopped before the signer
 * was called does not count as signing. A handoff without a command can still receive one, so its own
 * authorization must have ended too. The caller still proves chain finality.
 */
export async function readCreateTradeNeverSigned(
  pool: Pool,
  handoffId: string,
  owner: string,
): Promise<boolean | null> {
  const result = await pool.query<{ neverSigned: boolean }>(
    `SELECT COALESCE(((
         c.handoff_id IS NULL AND h.execution_status='pending'
         AND (h.execution_binding#>>'{buyerAuthorization,deadline}')::numeric
           < extract(epoch FROM clock_timestamp())
       ) OR (
         c.owner_service_id=$2
         AND c.state IN ('pending','dead_letter') AND c.signing_started_at IS NULL
         AND c.transaction_hash IS NULL
         AND (c.request_payload#>>'{buyerAuthorization,deadline}')::numeric
           < extract(epoch FROM clock_timestamp())
         AND NOT EXISTS (
           SELECT 1 FROM gasless_create_trade_attempts e
           WHERE e.command_id=c.command_id
             AND e.event_type IN ('signing','unknown','completed','observed')
             AND NOT (e.event_type='signing' AND EXISTS (
               SELECT 1 FROM gasless_create_trade_attempts stopped
               WHERE stopped.command_id=e.command_id AND stopped.generation=e.generation
                 AND stopped.reason='signer_not_invoked'
             ))
         )
       )) AND h.execution_status IN ('pending','accepted','queued') AND h.tx_hash IS NULL
         AND NOT (${priorExecution('h.handoff_id')}), false) AS "neverSigned"
     FROM settlement_handoffs h
     LEFT JOIN gasless_create_trade_commands c ON c.handoff_id=h.handoff_id
     WHERE h.handoff_id=$1 AND h.source_api_key_id=$2 AND h.phase='gasless_create_trade'`,
    [handoffId, owner],
  );
  return result.rows[0]?.neverSigned ?? null;
}
