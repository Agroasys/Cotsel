import type { Pool } from 'pg';
import type { IndexerConfig } from './config';
import { readProcessorCheckpoint } from './chainReadiness';

/** The processor checkpoint represents precisely one chain, deployment, and protocol. */
export async function assertIndexerDeploymentIdentity(
  pool: Pool,
  config: Pick<IndexerConfig, 'chainId' | 'contractAddress' | 'startBlock' | 'protocolVersion'>,
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(2037811605)');
    const { rows } = await client.query<{
      chain_id: string;
      address: string;
      start_block: number;
      protocol: string;
    }>('SELECT chain_id, address, start_block, protocol FROM escrow_indexer_deployment WHERE id=1');
    const existing = rows[0];
    const chain = String(config.chainId);
    const address = config.contractAddress.toLowerCase();
    if (existing) {
      if (
        existing.chain_id !== chain ||
        existing.address !== address ||
        existing.start_block !== config.startBlock ||
        existing.protocol !== config.protocolVersion
      )
        throw new Error('The indexer database is already bound to a different escrow deployment');
    } else {
      const checkpoint = await readProcessorCheckpoint(client);
      if (config.protocolVersion === 'order_v2' && checkpoint && checkpoint.height >= 0)
        throw new Error('Order escrow V2 needs its own indexer database with no prior checkpoint');
      await client.query(
        'INSERT INTO escrow_indexer_deployment(id, chain_id, address, start_block, protocol) VALUES (1, $1, $2, $3, $4)',
        [chain, address, config.startBlock, config.protocolVersion],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
