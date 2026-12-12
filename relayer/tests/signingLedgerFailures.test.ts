/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import { createPostgresSigningRequestLedger } from '../src/signingRequestLedger';

test('discards a connection when terminal write and transaction rollback both fail', async () => {
  const release = jest.fn();
  const query = jest.fn(async (sql: string) => {
    if (sql.startsWith('INSERT') || sql === 'ROLLBACK') throw new Error('connection lost');
    return { rowCount: 0 };
  });
  const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
  await expect(createPostgresSigningRequestLedger(pool).uncertain('request')).rejects.toThrow(
    'connection lost',
  );
  expect(query).toHaveBeenCalledWith('ROLLBACK');
  expect(release).toHaveBeenCalledWith(true);
});
