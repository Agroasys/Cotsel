import type { Pool, PoolClient } from 'pg';
import type { OrderIdentity } from '@agroasys/shared-db/orderContainment';
import type { OrderDiscrepancy } from '../core/orderEscrowV2Reconciliation';
import type { ContainmentState, GovernedUnpauseEvidence } from '../types';

export interface OrderContainmentRow {
  incident_reference: string;
  chain_id: string;
  escrow_address: string;
  order_key: string;
  episode: number;
  state: ContainmentState;
  codes: string[];
  findings: unknown[];
  last_reviewed_block: string;
  pause_observed_block: string | null;
  opened_at: Date;
  cleared_at: Date | null;
  approval_tx_hash: string | null;
  released_at: Date | null;
}
type Executor = Pool | PoolClient;
type Checkpoint = { number: number; hash: string };

const THIS_ORDER = 'chain_id=$1 AND escrow_address=$2 AND order_key=$3';
const identity = (order: OrderIdentity) => [order.chainId, order.escrowAddress, order.orderKey];

/** The incidents of version 2 orders. Only a governed recovery on chain can release one. */
export function createOrderContainments(database: Executor, newReference: () => string) {
  const one = async (sql: string, values: unknown[]): Promise<OrderContainmentRow | null> =>
    (await database.query<OrderContainmentRow>(sql, values)).rows[0] ?? null;

  return {
    /** The incident that stops this order now, or `null`. */
    open: (order: OrderIdentity) =>
      one(
        `SELECT * FROM reconcile_order_containments WHERE ${THIS_ORDER} AND state<>'RELEASED'`,
        identity(order),
      ),

    async listOpen(): Promise<OrderContainmentRow[]> {
      const { rows } = await database.query<OrderContainmentRow>(
        `SELECT * FROM reconcile_order_containments WHERE state<>'RELEASED' ORDER BY opened_at`,
      );
      return rows;
    },

    /** Opens an incident, or adds the difference to the open one. A cleared incident is contained again. */
    async contain(
      order: OrderIdentity,
      discrepancy: OrderDiscrepancy,
      checkpoint: Checkpoint,
    ): Promise<OrderContainmentRow> {
      const finding = JSON.stringify([{ ...discrepancy, checkpoint }]);
      const row = await one(
        `INSERT INTO reconcile_order_containments AS c
           (incident_reference, chain_id, escrow_address, order_key, episode, state, codes, findings,
            last_reviewed_block)
         SELECT $4, $1::bigint, $2, $3, COUNT(*) + 1, 'CONTAINED', ARRAY[$5::text], $6::jsonb, $7
           FROM reconcile_order_containments WHERE ${THIS_ORDER}
         ON CONFLICT (chain_id, escrow_address, order_key) WHERE state<>'RELEASED' DO UPDATE SET
           state='CONTAINED', cleared_at=NULL, updated_at=NOW(),
           codes=(SELECT ARRAY(SELECT DISTINCT unnest(c.codes || EXCLUDED.codes) ORDER BY 1)),
           findings=CASE WHEN c.findings @> EXCLUDED.findings THEN c.findings
                    ELSE c.findings || EXCLUDED.findings END,
           last_reviewed_block=GREATEST(c.last_reviewed_block, EXCLUDED.last_reviewed_block)
         RETURNING *`,
        [...identity(order), newReference(), discrepancy.code, finding, checkpoint.number],
      );
      return row!;
    },

    /** A clean review is evidence and no authority, so the order stays stopped. An older review clears nothing. */
    recordClean: (order: OrderIdentity, checkpoint: Checkpoint) =>
      one(
        `UPDATE reconcile_order_containments
         SET state='RECONCILED_PENDING_APPROVAL', cleared_at=NOW(), last_reviewed_block=$4, updated_at=NOW()
         WHERE ${THIS_ORDER} AND state='CONTAINED' AND last_reviewed_block<=$4 RETURNING *`,
        [...identity(order), checkpoint.number],
      ),

    /** Both witnesses read the pause of this order on chain at this final block. */
    recordPause: (order: OrderIdentity, checkpoint: Checkpoint) =>
      one(
        `UPDATE reconcile_order_containments SET pause_observed_block=$4, updated_at=NOW()
         WHERE ${THIS_ORDER} AND state<>'RELEASED' RETURNING *`,
        [...identity(order), checkpoint.number],
      ),

    /** One recovery transaction releases one incident. `null` means that the incident changed meanwhile. */
    release: (incidentReference: string, evidence: GovernedUnpauseEvidence) =>
      one(
        `UPDATE reconcile_order_containments
         SET state='RELEASED', approval=$2::jsonb, approval_tx_hash=$3, released_at=NOW(), updated_at=NOW()
         WHERE incident_reference=$1 AND state='RECONCILED_PENDING_APPROVAL'
           AND pause_observed_block IS NOT NULL RETURNING *`,
        [incidentReference, JSON.stringify(evidence), evidence.txHash],
      ),
  };
}
export type OrderContainments = ReturnType<typeof createOrderContainments>;
