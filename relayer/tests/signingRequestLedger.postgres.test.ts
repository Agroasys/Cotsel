import { connectSigningDatabase } from '../src/database';
import { logger } from '../src/logger';
import {
  createPostgresSigningRequestLedger,
  type SigningRequestMetadata,
} from '../src/signingRequestLedger';
import { manifestPath, withSigningLedgerPostgres } from './helpers/signingLedgerPostgres';

import { assertMigrationHistory, runVersionedMigrations } from '../../shared-db/migrate';
const metadata = (requestId = 'request-645', transactionNonce = 7): SigningRequestMetadata => ({
  requestId,
  intentHash: `0x${'12'.repeat(32)}`,
  requestHash: '34'.repeat(32),
  callerId: 'gateway',
  operation: 'finalize_after_dispute_window',
  chainId: 84532,
  signerAddress: '0x1000000000000000000000000000000000000001',
  transactionNonce,
  transactionType: 2,
  signerKeyFingerprint: '56'.repeat(32),
  authorizationExpiresAt: '2099-01-01T00:00:00.000Z',
});
const hash = `0x${'78'.repeat(32)}`;

describe('relayer-owned permanent signing ledger on PostgreSQL 16', () => {
  test('starts the runtime on a dedicated isolated-cohort ledger without changing service authority', async () => {
    await withSigningLedgerPostgres(async ({ runtime }) => {
      const environment = { ...process.env };
      Object.assign(process.env, {
        NODE_ENV: 'test',
        DB_HOST: runtime.options.host,
        DB_PORT: String(runtime.options.port),
        DB_NAME: 'cohort_old_relayer',
        DB_USER: 'relayer_runtime',
        DB_PASSWORD: 'fixture-runtime',
        DB_SSL_MODE: 'disable',
      });
      let connected;
      try {
        connected = await connectSigningDatabase();
        const { rows } = await connected.query(
          "SELECT current_database() AS database, current_user AS role, current_setting('app.service_name') AS service",
        );
        expect(rows[0]).toEqual({
          database: 'cohort_old_relayer',
          role: 'relayer_runtime',
          service: 'relayer',
        });
        await createPostgresSigningRequestLedger(connected).checkReadiness();
        await expect(connected.query('DELETE FROM relayer_signing_requests')).rejects.toThrow();
      } finally {
        await connected?.end();
        process.env = environment;
      }
    }, 'cohort_old_relayer');
  }, 60000);
  test('atomically claims one request and EOA nonce, retains context and refuses replacements after restart', async () => {
    await withSigningLedgerPostgres(async ({ runtime, connectRuntime, migration }) => {
      // The signer enforces durable commits even if the pool inherits an unsafe default.
      await runtime.query('SET synchronous_commit = off');
      const ledger = createPostgresSigningRequestLedger(runtime);
      await ledger.checkReadiness();
      expect(await Promise.all([ledger.begin(metadata()), ledger.begin(metadata())])).toEqual(
        expect.arrayContaining([true, false]),
      );
      for (const mutation of [
        { intentHash: `0x${'ab'.repeat(32)}` },
        { requestHash: 'ab'.repeat(32) },
        { callerId: 'other-caller' },
        { signerKeyFingerprint: 'ab'.repeat(32) },
        { operation: 'open_dispute' },
        { transactionNonce: 8 },
      ])
        expect(await ledger.begin({ ...metadata(), ...mutation })).toBe(false);
      expect(await ledger.begin(metadata('different-request-same-nonce'))).toBe(false);
      await ledger.complete(metadata().requestId, hash);
      const restarted = createPostgresSigningRequestLedger(connectRuntime());
      expect(await restarted.begin(metadata())).toBe(false);
      const {
        rows: [row],
      } = await runtime.query(
        `SELECT r.*, e.outcome, e.transaction_hash FROM relayer_signing_requests r
         JOIN relayer_signing_request_events e USING (request_id)`,
      );
      expect(row).toMatchObject({
        request_id: metadata().requestId,
        intent_hash: metadata().intentHash,
        request_hash: metadata().requestHash,
        caller_id: 'gateway',
        chain_id: '84532',
        signer_address: metadata().signerAddress,
        signer_key_fingerprint: metadata().signerKeyFingerprint,
        transaction_nonce: '7',
        transaction_type: 2,
        outcome: 'signed',
        transaction_hash: hash,
      });
      await expect(restarted.uncertain(metadata().requestId)).rejects.toThrow();
      await expect(restarted.complete(metadata().requestId, hash)).rejects.toThrow();
      await assertMigrationHistory({ pool: runtime, serviceName: 'relayer', manifestPath });
      const rerun = await runVersionedMigrations({
        pool: migration,
        serviceName: 'relayer',
        manifestPath,
        runtimeDbUser: 'relayer_runtime',
      });
      expect(rerun).toEqual({ declared: 1, applied: [] });
    });
  }, 60000);

  test('never purges old requests and records uncertainty with only one terminal winner', async () => {
    await withSigningLedgerPostgres(async ({ runtime }) => {
      const ledger = createPostgresSigningRequestLedger(runtime);
      await runtime.query(
        `INSERT INTO relayer_signing_requests (request_id,intent_hash,request_hash,caller_id,operation,
         chain_id,signer_address,transaction_nonce,transaction_type,signer_key_fingerprint,
         authorization_expires_at,signing_started_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'2000-01-01','1999-01-01')`,
        Object.values(metadata('aged-request', 9)).slice(0, 10),
      );
      expect(await ledger.begin(metadata('aged-request', 9))).toBe(false);
      await ledger.begin(metadata());
      const terminals = await Promise.allSettled([
        ledger.uncertain(metadata().requestId),
        ledger.complete(metadata().requestId, hash),
      ]);
      expect(terminals.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const event = await runtime.query('SELECT * FROM relayer_signing_request_events');
      expect(event.rowCount).toBe(1);
      const uncertainId = 'definite-unknown';
      await ledger.begin(metadata(uncertainId, 10));
      await ledger.uncertain(uncertainId);
      expect(
        (
          await runtime.query(
            'SELECT outcome,transaction_hash FROM relayer_signing_request_events WHERE request_id=$1',
            [uncertainId],
          )
        ).rows,
      ).toEqual([{ outcome: 'unknown', transaction_hash: null }]);
      await expect(ledger.complete('unclaimed-request', hash)).rejects.toThrow();
      await expect(ledger.complete(uncertainId, hash)).rejects.toThrow();
    });
  }, 60000);

  test('enforces runtime RLS and append-only privileges plus owner mutation guards', async () => {
    await withSigningLedgerPostgres(async ({ runtime, connectRuntime, migration }) => {
      const ledger = createPostgresSigningRequestLedger(runtime);
      await ledger.begin(metadata());
      await ledger.complete(metadata().requestId, hash);
      for (const table of ['relayer_signing_requests', 'relayer_signing_request_events']) {
        for (const statement of [
          `UPDATE ${table} SET request_id=request_id`,
          `DELETE FROM ${table}`,
          `TRUNCATE ${table} CASCADE`,
        ]) {
          await expect(runtime.query(statement)).rejects.toThrow('permission denied');
          await expect(migration.query(statement)).rejects.toThrow('immutable');
        }
      }
      const wrong = connectRuntime('gateway');
      expect((await wrong.query('SELECT * FROM relayer_signing_requests')).rowCount).toBe(0);
      await expect(
        createPostgresSigningRequestLedger(wrong).begin(metadata('wrong-service', 8)),
      ).rejects.toThrow('row-level security');
      await expect(createPostgresSigningRequestLedger(wrong).checkReadiness()).rejects.toThrow();
      await expect(
        runtime.query(
          'INSERT INTO cotsel_schema_migrations SELECT * FROM cotsel_schema_migrations',
        ),
      ).rejects.toThrow('permission denied');
      const columns = await runtime.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name LIKE 'relayer_signing%'",
      );
      expect(
        columns.rows.map((row: { column_name: string }) => row.column_name).join(','),
      ).not.toMatch(/signed_transaction|signature|private_key/);
    });
  }, 60000);
  test('an idle database failover is handled and the pool can establish a replacement', async () => {
    await withSigningLedgerPostgres(async ({ admin, runtime }) => {
      const environment = { ...process.env };
      const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
      Object.assign(process.env, {
        NODE_ENV: 'test',
        DB_HOST: runtime.options.host,
        DB_PORT: String(runtime.options.port),
        DB_NAME: 'cotsel_relayer',
        DB_USER: 'relayer_runtime',
        DB_PASSWORD: 'fixture-runtime',
        DB_SSL_MODE: 'disable',
      });
      const pool = await connectSigningDatabase();
      try {
        const {
          rows: [connection],
        } = await pool.query('SELECT pg_backend_pid() AS pid');
        const disconnected = new Promise<void>((resolve) => pool.once('error', () => resolve()));
        await admin.query('SELECT pg_terminate_backend($1)', [connection.pid]);
        await disconnected;
        expect(log).toHaveBeenCalledWith('Signing ledger idle connection failed');
        await createPostgresSigningRequestLedger(pool).checkReadiness();
      } finally {
        await pool.end();
        process.env = environment;
        log.mockRestore();
      }
    });
  });
});
