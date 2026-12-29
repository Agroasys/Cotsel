/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Pool } from 'pg';
import { GaslessRelayerBroadcastLock } from './gaslessSettlementExecutionService';

export const GASLESS_RELAYER_BROADCAST_LOCK_KEY = 'gasless-relayer:broadcast';

/**
 * Covers only nonce choice, signature and first broadcast. The durable create-trade worker waits for
 * confirmation outside every lock, so it takes this one and not the lock above.
 */
const GASLESS_RELAYER_SIGNING_LOCK_KEY = 'gasless-relayer:signing';

export function createPostgresGaslessRelayerBroadcastLock(pool: Pool): GaslessRelayerBroadcastLock {
  return createLock(pool, GASLESS_RELAYER_BROADCAST_LOCK_KEY);
}

export function createPostgresGaslessRelayerSigningLock(pool: Pool): GaslessRelayerBroadcastLock {
  return createLock(pool, GASLESS_RELAYER_SIGNING_LOCK_KEY);
}

/** Excludes every other use of the relayer key. The order of the two locks is fixed here. */
export function createPostgresRelayerKeyLock(pool: Pool): GaslessRelayerBroadcastLock {
  const broadcast = createPostgresGaslessRelayerBroadcastLock(pool);
  const signing = createPostgresGaslessRelayerSigningLock(pool);
  return { runExclusive: (work) => broadcast.runExclusive(() => signing.runExclusive(work)) };
}

function createLock(pool: Pool, key: string): GaslessRelayerBroadcastLock {
  return {
    async runExclusive(handler) {
      const client = await pool.connect();

      try {
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
        return await handler();
      } finally {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
        } finally {
          client.release();
        }
      }
    },
  };
}
