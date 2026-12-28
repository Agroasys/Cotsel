import type { Pool, PoolClient } from 'pg';
import { borrowClient } from '../database/pool-client';
import { getErrorMessage } from '../utils/errors';
import { Logger } from '../utils/logger';

const ORACLE_ACTION_LOCK_NAMESPACE = 91308;

export interface OracleActionLock {
  withLock<T>(actionKey: string, work: () => Promise<T>): Promise<T>;
  /** Runs the work only if nobody holds the key. Otherwise it throws what `busy` returns. */
  withFreeLock<T>(key: string, work: () => Promise<T>, busy: () => Error): Promise<T>;
}

export const NOOP_ORACLE_ACTION_LOCK: OracleActionLock = {
  withLock: async <T>(_actionKey: string, work: () => Promise<T>): Promise<T> => work(),
  withFreeLock: async <T>(_key: string, work: () => Promise<T>): Promise<T> => work(),
};

/**
 * Never throws: the work is done, and its result must reach the caller. Returns false when the
 * connection must be closed, which also frees the lock.
 */
async function releaseLock(client: PoolClient, actionKey: string): Promise<boolean> {
  try {
    const result = await client.query<{ unlocked: boolean }>(
      'SELECT pg_advisory_unlock($1, hashtext($2)) AS unlocked',
      [ORACLE_ACTION_LOCK_NAMESPACE, actionKey],
    );

    if (!result.rows[0]?.unlocked) {
      Logger.error('Oracle action advisory lock was not held during release', { actionKey });
    }
    return true;
  } catch (error) {
    Logger.error('Oracle advisory lock release failed; closing its connection', {
      actionKey,
      error: getErrorMessage(error),
    });
    return false;
  }
}

export function createPostgresOracleActionLock(pool: Pool): OracleActionLock {
  async function run<T>(
    key: string,
    acquire: (client: PoolClient) => Promise<void>,
    work: () => Promise<T>,
  ): Promise<T> {
    const { client, giveBack } = await borrowClient(pool);
    let acquired = false;

    try {
      await acquire(client);
      acquired = true;
      return await work();
    } finally {
      giveBack(acquired && !(await releaseLock(client, key)));
    }
  }

  return {
    withLock: (actionKey, work) =>
      run(
        actionKey,
        async (client) => {
          await client.query('SELECT pg_advisory_lock($1, hashtext($2))', [
            ORACLE_ACTION_LOCK_NAMESPACE,
            actionKey,
          ]);
        },
        work,
      ),
    withFreeLock: (key, work, busy) =>
      run(
        key,
        async (client) => {
          const { rows } = await client.query<{ free: boolean }>(
            'SELECT pg_try_advisory_lock($1, hashtext($2)) AS free',
            [ORACLE_ACTION_LOCK_NAMESPACE, key],
          );
          if (!rows[0]?.free) throw busy();
        },
        work,
      ),
  };
}
