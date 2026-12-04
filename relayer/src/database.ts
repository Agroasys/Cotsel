/** SPDX-License-Identifier: Apache-2.0 */
import path from 'node:path';
import { logger } from './logger';
import { createServicePool } from '@agroasys/shared-db';
import { assertMigrationHistory } from '@agroasys/shared-db/migrate';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the signing ledger`);
  return value;
}

/** Relayer credentials never connect to Gateway or Oracle databases. No runtime DDL. */
export async function connectSigningDatabase() {
  const database = required('DB_NAME');
  // Isolated cohorts use distinct names. Service entitlements and the exact
  // migration/schema identity below remain authoritative for ledger access.
  if (database.length > 63 || !/^[a-z][a-z0-9_]*_relayer$/.test(database))
    throw new Error('Signing ledger requires a dedicated database ending in _relayer');
  const production = process.env.NODE_ENV?.trim() === 'production';
  const sslMode = process.env.DB_SSL_MODE?.trim() || (production ? 'verify-full' : 'disable');
  if (production && sslMode !== 'verify-full')
    throw new Error('Signing ledger requires verified database TLS');
  const port = Number(process.env.DB_PORT || '5432');
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535)
    throw new Error('DB_PORT is invalid');
  const pool = createServicePool({
    serviceName: 'relayer',
    connectionRole: 'runtime',
    host: required('DB_HOST'),
    database,
    port,
    user: required('DB_USER'),
    password: required('DB_PASSWORD'),
    sslMode: sslMode as 'verify-full' | 'disable' | 'require',
    max: 5,
  });
  pool.on('error', () => logger.error('Signing ledger idle connection failed'));
  try {
    await assertMigrationHistory({
      pool,
      serviceName: 'relayer',
      manifestPath: path.join(__dirname, 'database/migrations.json'),
    });
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
