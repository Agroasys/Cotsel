import type { Pool, PoolClient } from 'pg';

export interface SigningRequestMetadata {
  requestId: string;
  intentHash: string;
  requestHash: string;
  callerId: string;
  operation: string;
  chainId: number;
  signerAddress: string;
  transactionNonce: number;
  transactionType: 0 | 2;
  signerKeyFingerprint: string;
  authorizationExpiresAt: string;
}

export interface SigningRequestLedger {
  /** Commits permanent signing-started evidence before a possible KMS call. */
  begin(input: SigningRequestMetadata): Promise<boolean>;
  complete(requestId: string, transactionHash: string): Promise<void>;
  uncertain(requestId: string): Promise<void>;
  checkReadiness(): Promise<void>;
}

export function createPostgresSigningRequestLedger(pool: Pool): SigningRequestLedger {
  async function durableWrite<T>(write: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      // A cluster or session default must not acknowledge a signing claim before WAL durability.
      await client.query('SET LOCAL synchronous_commit = on');
      await client.query("SET LOCAL lock_timeout = '3s'");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const result = await write(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Never recycle a connection whose transaction cleanup failed.
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
  async function terminal(requestId: string, outcome: 'signed' | 'unknown', hash?: string) {
    const result = await durableWrite((client) =>
      client.query(
        `INSERT INTO relayer_signing_request_events (request_id, outcome, transaction_hash)
       VALUES ($1, $2, $3) RETURNING request_id`,
        [requestId, outcome, hash?.toLowerCase() ?? null],
      ),
    );
    if (result.rowCount !== 1) throw new Error('Signing terminal evidence was not persisted');
  }
  return {
    async begin(input) {
      const result = await durableWrite((client) =>
        client.query(
          `INSERT INTO relayer_signing_requests (
           request_id, intent_hash, request_hash, caller_id, operation, chain_id,
           signer_address, transaction_nonce, transaction_type, signer_key_fingerprint,
           authorization_expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT DO NOTHING RETURNING request_id`,
          [
            input.requestId,
            input.intentHash.toLowerCase(),
            input.requestHash.toLowerCase(),
            input.callerId,
            input.operation,
            input.chainId,
            input.signerAddress.toLowerCase(),
            input.transactionNonce,
            input.transactionType,
            input.signerKeyFingerprint.toLowerCase(),
            input.authorizationExpiresAt,
          ],
        ),
      );
      return result.rowCount === 1;
    },
    complete: (requestId, hash) => terminal(requestId, 'signed', hash),
    uncertain: (requestId) => terminal(requestId, 'unknown'),
    async checkReadiness() {
      const result = await pool.query<{ ready: boolean }>(
        `SELECT current_setting('app.service_name', true) = 'relayer'
          AND row_security_active('relayer_signing_requests'::regclass)
          AND row_security_active('relayer_signing_request_events'::regclass)
          AND has_table_privilege(current_user, 'relayer_signing_requests', 'SELECT')
          AND has_table_privilege(current_user, 'relayer_signing_requests', 'INSERT')
          AND has_table_privilege(current_user, 'relayer_signing_request_events', 'SELECT')
          AND has_table_privilege(current_user, 'relayer_signing_request_events', 'INSERT')
          AND NOT has_table_privilege(current_user, 'relayer_signing_requests', 'UPDATE,DELETE,TRUNCATE')
          AND NOT has_table_privilege(current_user, 'relayer_signing_request_events', 'UPDATE,DELETE,TRUNCATE')
          AS ready`,
      );
      if (result.rows[0]?.ready !== true)
        throw new Error('Signing ledger runtime boundary is unavailable');
    },
  };
}
