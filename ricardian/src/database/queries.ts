import { pool } from './connection';
import { RicardianHashRow } from '../types';
import { createPostgresNonceStore } from '@agroasys/shared-auth';
import { DocumentConflictError } from '../errors';
import { isDeepStrictEqual } from 'node:util';

const serviceAuthNonceStore = createPostgresNonceStore({
  tableName: 'ricardian_auth_nonces',
  query: (sql, params) => pool.query(sql, params),
});

export async function createRicardianHash(data: {
  requestId: string;
  tenantId: string;
  documentRef: string;
  hash: string;
  rulesVersion: string;
  canonicalJson: string;
  metadata: Record<string, unknown>;
}): Promise<RicardianHashRow> {
  const inserted = await pool.query<RicardianHashRow>(
    `INSERT INTO ricardian_hashes (
        request_id,
        tenant_id,
        document_ref,
        hash,
        rules_version,
        canonical_json,
        metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (hash, document_ref)
     DO NOTHING
     RETURNING *`,
    [
      data.requestId,
      data.tenantId,
      data.documentRef,
      data.hash,
      data.rulesVersion,
      data.canonicalJson,
      JSON.stringify(data.metadata),
    ],
  );

  if (inserted.rows[0]) {
    return inserted.rows[0];
  }

  const existing = await pool.query<RicardianHashRow>(
    `SELECT *
     FROM ricardian_hashes
     WHERE hash = $1 AND document_ref = $2
     LIMIT 1`,
    [data.hash, data.documentRef],
  );
  const row = existing.rows[0];
  // A different tenant (or an untenanted legacy row) never inherits an existing registration.
  const isIdentical =
    row?.tenant_id === data.tenantId &&
    row.rules_version === data.rulesVersion &&
    row.canonical_json === data.canonicalJson &&
    isDeepStrictEqual(row.metadata, data.metadata);

  if (!row || !isIdentical) {
    throw new DocumentConflictError(data.hash, data.documentRef);
  }

  return row;
}

export async function getRicardianHash(hash: string): Promise<RicardianHashRow | null> {
  const result = await pool.query<RicardianHashRow>(
    `SELECT *
     FROM ricardian_hashes
     WHERE hash = $1
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    [hash],
  );

  return result.rows[0] || null;
}

export async function getTenantRicardianHash(
  hash: string,
  tenantId: string,
): Promise<RicardianHashRow | null> {
  const result = await pool.query<RicardianHashRow>(
    `SELECT *
     FROM ricardian_hashes
     WHERE hash = $1 AND tenant_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [hash, tenantId],
  );

  return result.rows[0] || null;
}

/**
 * A registration made before tenants were recorded. A hash that any tenant has since registered is
 * not returned, because that tenant's own registration then decides who owns it.
 */
export async function getUntenantedRicardianHash(hash: string): Promise<RicardianHashRow | null> {
  const result = await pool.query<RicardianHashRow>(
    `SELECT *
     FROM ricardian_hashes r
     WHERE r.hash = $1 AND r.tenant_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ricardian_hashes owned WHERE owned.hash = r.hash AND owned.tenant_id IS NOT NULL
       )
     ORDER BY r.created_at ASC, r.id ASC
     LIMIT 1`,
    [hash],
  );

  return result.rows[0] || null;
}

export async function consumeServiceAuthNonce(
  apiKey: string,
  nonce: string,
  ttlSeconds: number,
): Promise<boolean> {
  return serviceAuthNonceStore.consume(apiKey, nonce, ttlSeconds);
}
