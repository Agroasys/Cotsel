/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';

type CommandState =
  'pending' | 'leased' | 'signing' | 'unknown' | 'completed' | 'observed' | 'dead_letter';
export interface CreateTradeCommandObservation {
  commandId: string;
  handoffId: string;
  requestId: string;
  state: CommandState;
  redriveEligible?: boolean;
  generation: string;
  attempts: number;
  transactionHash: string | null;
  outcomeStatus: string | null;
  currentOutcomeHash: string | null;
  currentOutcomeFailure: string | null;
  failureCode: string | null;
  updatedAt: Date;
}

export const COLUMNS = `c.command_id AS "commandId", c.handoff_id AS "handoffId", c.application_request_id AS "requestId", c.state,
  c.generation::text, c.attempt_count AS attempts, c.transaction_hash AS "transactionHash",
  o.outcome_status AS "outcomeStatus", o.transaction_hash AS "currentOutcomeHash",
  o.failure_code AS "currentOutcomeFailure", c.failure_code AS "failureCode", c.updated_at AS "updatedAt"`;
export const COMMAND_OUTCOME = `o.application_request_id=c.application_request_id AND o.resource_id=c.handoff_id
  AND o.resource_type='settlement_handoff' AND o.operation='create_trade'`;
export const PRIOR_EXECUTION = `EXISTS (
  SELECT 1 FROM gasless_transaction_outcomes o
  WHERE o.resource_type = 'settlement_handoff' AND o.resource_id = c.handoff_id
    AND o.operation = 'create_trade'
) OR EXISTS (
  SELECT 1 FROM gasless_nonce_reservations n
  WHERE n.resource_type = 'settlement_handoff' AND n.resource_id = c.handoff_id
    AND n.operation = 'create_trade' AND n.reservation_status IN ('signing', 'signed')
)`;

export const REDRIVE_ELIGIBLE = `c.state='dead_letter' AND c.transaction_hash IS NULL AND c.signing_started_at IS NULL
  AND NOT (${PRIOR_EXECUTION}) AND NOT EXISTS (
    SELECT 1 FROM gasless_create_trade_attempts e WHERE e.command_id=c.command_id AND e.event_type='redriven'
  )`;

const OBSERVATION = `SELECT ${COLUMNS}, (${REDRIVE_ELIGIBLE}) AS "redriveEligible"
  FROM gasless_create_trade_commands c
  LEFT JOIN gasless_transaction_outcomes o ON ${COMMAND_OUTCOME}`;

export interface CreateTradeCommandListScope {
  unresolvedOnly: boolean;
  limit: number;
  offset: number;
}

export function createCreateTradeCommandReads(pool: Pool) {
  return {
    async inspect(commandId: string): Promise<CreateTradeCommandObservation | null> {
      const { rows } = await pool.query<CreateTradeCommandObservation>(
        `${OBSERVATION} WHERE c.command_id=$1`,
        [commandId],
      );
      return rows[0] ?? null;
    },

    /** Newest change first. A command is resolved once its final result is recorded. */
    async list(scope: CreateTradeCommandListScope): Promise<CreateTradeCommandObservation[]> {
      const { rows } = await pool.query<CreateTradeCommandObservation>(
        `${OBSERVATION}
         WHERE NOT $1::boolean OR c.state NOT IN ('completed','observed')
         ORDER BY c.updated_at DESC, c.command_id LIMIT $2 OFFSET $3`,
        [scope.unresolvedOnly, scope.limit, scope.offset],
      );
      return rows;
    },
  };
}
