/** SPDX-License-Identifier: Apache-2.0 */
import type { Pool, PoolClient } from 'pg';
import { getErrorMessage } from '../utils/errors';
import { Logger } from '../utils/logger';

/**
 * The pool does not listen to a client in use. Without a listener, a lost connection ends the
 * process, even between a claimed send and the record of its hash.
 */
export async function borrowClient(
  pool: Pool,
): Promise<{ client: PoolClient; giveBack: (discard: boolean) => void }> {
  const client = await pool.connect();
  let lost = false;
  const onLost = (error: Error) => {
    lost = true;
    Logger.error('Oracle database connection was lost while in use', {
      error: getErrorMessage(error),
    });
  };
  client.on('error', onLost);
  return {
    client,
    giveBack: (discard) => {
      const close = discard || lost;
      if (!close) client.removeListener('error', onLost);
      client.release(close);
    },
  };
}
