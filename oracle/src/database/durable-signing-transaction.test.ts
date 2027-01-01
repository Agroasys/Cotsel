/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool } from 'pg';
import { durableSigningTransaction } from './durable-signing-transaction';

test.each([false, true])(
  'an ambiguous commit is not success; rollback failure discards the connection (%s)',
  async (rollbackFails) => {
    const release = jest.fn();
    const query = jest.fn(async (sql: string) => {
      if (sql === 'COMMIT') throw new Error('commit response lost');
      if (sql === 'ROLLBACK' && rollbackFails) throw new Error('disconnected');
      return { rows: [] };
    });
    const pool = {
      connect: async () => ({ query, on: jest.fn(), removeListener: jest.fn(), release }),
    } as unknown as Pool;
    await expect(durableSigningTransaction(pool, async () => 'must not escape')).rejects.toThrow(
      'commit response lost',
    );
    expect(query).toHaveBeenCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledWith(rollbackFails);
  },
);
