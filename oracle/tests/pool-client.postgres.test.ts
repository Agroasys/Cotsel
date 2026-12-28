/** SPDX-License-Identifier: Apache-2.0 */
import { Pool } from 'pg';
import { durableSigningTransaction } from '../src/database/durable-signing-transaction';

const run = process.env.RUN_ORACLE_DISPATCH_POSTGRES === 'true' ? it : it.skip;

run('reports a connection lost during the signing record and keeps the pool usable', async () => {
  const pool = new Pool({ connectionString: process.env.ORACLE_DISPATCH_POSTGRES_ADMIN_URL });
  try {
    await expect(
      durableSigningTransaction(pool, async (client) => {
        const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
        await pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.query('SELECT 1');
      }),
    ).rejects.toThrow();
    expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
  } finally {
    await pool.end();
  }
});
