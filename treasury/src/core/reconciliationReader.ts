/** SPDX-License-Identifier: Apache-2.0 */
import { Pool } from 'pg';
import { resolvePostgresSslConfig } from '@agroasys/shared-db';
import { config } from '../config';

export type QueryReader = Pick<Pool, 'query'>;
export type PoolLike = QueryReader & Partial<Pick<Pool, 'connect'>>;

/** The connection to the evidence of the reconciliation service, or null when none is configured. */
export function configuredReconciliationReader(): Pool | null {
  if (!config.reconciliationDb) return null;
  const { host, port, name, user, password, sslMode } = config.reconciliationDb;
  return new Pool({
    host,
    port,
    database: name,
    user,
    password,
    ssl: resolvePostgresSslConfig(sslMode),
    options: '-c app.service_name=reconciliation',
    max: 2,
  });
}

/** `BIGINT` arrives as a string from `pg`, and `Number(null)` is `0`. */
export function toBlockNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
