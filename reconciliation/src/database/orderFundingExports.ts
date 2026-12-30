/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool, PoolClient } from 'pg';
import { FundingExportError, type FundingExport } from '../core/orderFundingExport';
import type { OrderDeployment } from './orderRuns';

type Accepted = { export_id: string; cutoff: Date; records_digest: string; reviewed: boolean };

/**
 * Accepts a verified export when it is newer than the last one and keeps every order that was ever named, with the
 * same funding. A smaller or changed export is refused and stays refused: nothing here can approve it.
 */
async function accept(
  client: PoolClient,
  { chainId, escrowAddress }: OrderDeployment,
  { evidence, digests }: FundingExport,
  storageVersion: string | null,
): Promise<{ alreadyReviewed: boolean }> {
  const scope = [chainId, escrowAddress];
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `order-funding:${chainId}:${escrowAddress}`,
  ]);
  const { rows } = await client.query<Accepted>(
    `SELECT export_id, cutoff, records_digest,
       EXISTS (SELECT 1 FROM reconcile_order_runs run WHERE run.export_id = one.export_id AND status = 'COMPLETED')
         AS reviewed
     FROM reconcile_order_funding_exports one
     WHERE (chain_id = $1 AND escrow_address = $2) OR export_id = $3
     ORDER BY (export_id = $3) DESC, cutoff DESC LIMIT 2`,
    [...scope, evidence.exportId],
  );
  const same = rows.find((row) => row.export_id === evidence.exportId);
  const latest = rows.find((row) => row !== same);
  if (
    same &&
    (same.records_digest !== evidence.recordsDigest ||
      same.cutoff.getTime() !== Date.parse(evidence.cutoff))
  )
    throw new FundingExportError(
      'EXPORT_CONTRADICTORY',
      `The funding export ${evidence.exportId} was accepted before with other contents`,
    );
  if (latest && latest.cutoff.getTime() >= Date.parse(evidence.cutoff))
    throw new FundingExportError(
      'EXPORT_REPLAYED',
      'The funding export is not newer than the last one',
    );
  if (same) return { alreadyReviewed: same.reviewed };

  const known = await client.query<{ order_key: string; funding_digest: string }>(
    `SELECT order_key, funding_digest FROM reconcile_order_funding_records
     WHERE chain_id = $1 AND escrow_address = $2 ORDER BY order_key`,
    scope,
  );
  const removed = known.rows.filter(({ order_key }) => !digests.has(order_key));
  if (removed.length)
    throw new FundingExportError(
      'EXPORT_ORDER_REMOVED',
      `The funding export leaves out ${removed.length} known orders, first ${removed[0].order_key}`,
    );
  const changed = known.rows.find((row) => digests.get(row.order_key) !== row.funding_digest);
  if (changed)
    throw new FundingExportError(
      'EXPORT_ORDER_CHANGED',
      `The funding export changes the funding of order ${changed.order_key}`,
    );

  await client.query(
    `INSERT INTO reconcile_order_funding_exports
       (export_id, chain_id, escrow_address, cutoff, records_digest, record_count, key_id, storage_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      evidence.exportId,
      ...scope,
      evidence.cutoff,
      evidence.recordsDigest,
      evidence.recordCount,
      evidence.keyId,
      storageVersion,
    ],
  );
  const knownKeys = new Set(known.rows.map(({ order_key }) => order_key));
  const added = [...digests].filter(([orderKey]) => !knownKeys.has(orderKey));
  await client.query(
    `INSERT INTO reconcile_order_funding_records
       (chain_id, escrow_address, order_key, funding_digest, first_export_id)
     SELECT $1, $2, order_key, funding_digest, $3 FROM unnest($4::text[], $5::text[]) AS new(order_key, funding_digest)`,
    [
      ...scope,
      evidence.exportId,
      added.map(([orderKey]) => orderKey),
      added.map(([, digest]) => digest),
    ],
  );
  return { alreadyReviewed: false };
}

export async function acceptFundingExport(
  pool: Pool,
  deployment: OrderDeployment,
  given: FundingExport,
  storageVersion: string | null,
): Promise<{ alreadyReviewed: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await accept(client, deployment, given, storageVersion);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
