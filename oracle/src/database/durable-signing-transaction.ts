/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool, PoolClient } from 'pg';
import { borrowClient } from './pool-client';

/** A successful result requires a synchronous commit; an ambiguous commit never authorizes signing. */
export async function durableSigningTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const { client, giveBack } = await borrowClient(pool);
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit=on');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    giveBack(discard);
  }
}
