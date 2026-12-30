/** SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { manifestBytes } from '@agroasys/shared-db/reconciliationEvidence';
import {
  ORDER_RUN_SCHEMA,
  type OrderFundingExportEvidence,
  type OrderRunManifest,
} from '@agroasys/shared-db/orderRunEvidence';
import type { FindingSigner } from '../core/findingSigner';

export interface OrderDeployment {
  chainId: number;
  escrowAddress: string;
}
/** One review of a deployment, for one accepted export of the application. */
export interface OrderRunScope extends OrderDeployment {
  fundingExport: OrderFundingExportEvidence;
}
export type OrderRunResult = Pick<
  OrderRunManifest,
  | 'coverageComplete'
  | 'codehash'
  | 'deploymentBlock'
  | 'checkpoint'
  | 'checkpointAt'
  | 'treasuryAccrued'
  | 'orders'
  | 'gaps'
>;

const HELD = `run_key = $1 AND lease_owner = $2 AND status = 'RUNNING' AND lease_expires_at > NOW()`;

/** Durable reviews of one version 2 deployment. Only the worker that holds the lease can publish its run. */
export function createOrderRuns(pool: Pool) {
  const inTransaction = async <T>(work: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };

  return {
    /** Starts a run, and marks one that died as abandoned. Null while another worker is still at work. */
    start: (
      { chainId, escrowAddress, fundingExport }: OrderRunScope,
      owner: string,
      leaseMs: number,
    ) =>
      inTransaction(async (client): Promise<string | null> => {
        await client.query(
          `UPDATE reconcile_order_runs SET status = 'ABANDONED', finished_at = NOW()
           WHERE chain_id = $1 AND escrow_address = $2 AND status = 'RUNNING' AND lease_expires_at <= NOW()`,
          [chainId, escrowAddress],
        );
        const started = await client.query<{ run_key: string }>(
          `INSERT INTO reconcile_order_runs (run_key, chain_id, escrow_address, lease_owner, lease_expires_at, export_id)
           VALUES ($1, $2, $3, $4, NOW() + make_interval(secs => $5::double precision / 1000), $6)
           ON CONFLICT (chain_id, escrow_address) WHERE status = 'RUNNING' DO NOTHING
           RETURNING run_key`,
          [
            `order-v2-${randomUUID()}`,
            chainId,
            escrowAddress,
            owner,
            leaseMs,
            fundingExport.exportId,
          ],
        );
        return started.rows[0]?.run_key ?? null;
      }),

    async heartbeat(runKey: string, owner: string, leaseMs: number): Promise<boolean> {
      const kept = await pool.query(
        `UPDATE reconcile_order_runs
         SET lease_expires_at = NOW() + make_interval(secs => $3::double precision / 1000) WHERE ${HELD}`,
        [runKey, owner, leaseMs],
      );
      return kept.rowCount === 1;
    },

    /** Signs and stores the whole result. A lost lease or a failed signature leaves nothing published. */
    complete: (
      runKey: string,
      owner: string,
      fundingExport: OrderFundingExportEvidence,
      result: OrderRunResult,
      signer: FindingSigner,
    ) =>
      inTransaction(async (client): Promise<OrderRunManifest> => {
        const held = await client.query<{ chain_id: string; escrow_address: string; now: Date }>(
          `SELECT chain_id, escrow_address, NOW() AS now FROM reconcile_order_runs WHERE ${HELD} FOR UPDATE`,
          [runKey, owner],
        );
        const run = held.rows[0];
        if (!run) throw new Error(`Another worker may have replaced the run ${runKey}`);
        const contained = await client.query<{ order_key: string }>(
          `SELECT order_key FROM reconcile_order_containments
           WHERE chain_id = $1 AND escrow_address = $2 AND state <> 'RELEASED' ORDER BY order_key`,
          [run.chain_id, run.escrow_address],
        );
        const manifest: OrderRunManifest = {
          ...result,
          fundingExport,
          schemaVersion: ORDER_RUN_SCHEMA,
          runKey,
          keyId: signer.keyId,
          chainId: run.chain_id,
          escrowAddress: run.escrow_address,
          completedAt: run.now.toISOString(),
          containedOrders: contained.rows.map(({ order_key }) => order_key),
        };
        const signature = await signer.sign(manifestBytes(manifest));
        const sealed = await client.query(
          `UPDATE reconcile_order_runs
           SET status = 'COMPLETED', finished_at = $3, manifest = $4::jsonb, signature = $5, key_id = $6
           WHERE run_key = $1 AND lease_owner = $2 AND status = 'RUNNING' AND lease_expires_at > clock_timestamp()`,
          [
            runKey,
            owner,
            run.now,
            JSON.stringify(manifest),
            signature.toString('base64'),
            signer.keyId,
          ],
        );
        if (sealed.rowCount !== 1) throw new Error(`The lease of the run ${runKey} ended`);
        return manifest;
      }),

    async fail(runKey: string, owner: string, reason: string): Promise<void> {
      await pool.query(
        `UPDATE reconcile_order_runs SET status = 'FAILED', finished_at = NOW(), failure = $3 WHERE ${HELD}`,
        [runKey, owner, reason],
      );
    },
  };
}
export type OrderRuns = ReturnType<typeof createOrderRuns>;
