/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Exports that are built and published against the real schemas of Treasury and reconciliation. A mode makes one thing
 * go wrong at a chosen moment.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { runVersionedMigrations } from '@agroasys/shared-db/migrate';
import type { SettlementScope } from '../../src/core/settlementScope';
import { alwaysCanonicalVerifier, recordingCanonicalityWriter } from './chainCanonicality';
import { completeAndSealRun, testRunVerifier } from './sealedReconciliationRun';

export const ESCROW = `0x${'e2'.repeat(20)}`;
export const word = (digit: string) => `0x${digit.repeat(64)}`;
export const orderRunKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

export type ExportPublication = Awaited<ReturnType<typeof startExportPublication>>;

export async function startExportPublication() {
  const suffix = randomBytes(6).toString('hex');
  const treasuryName = `publication_t_${suffix}`;
  const reconciliationName = `publication_r_${suffix}`;
  const readerRole = `publication_reader_${suffix}`;
  const runtimeRole = `publication_runtime_${suffix}`;
  const connection = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
  const admin = new Pool({ ...connection, database: 'postgres' });
  let treasury: Pool;
  /** The exports are built with exactly the rights of the running service. */
  let runtime: Pool;
  let reconciliation: Pool;
  let reader: Pool;
  let closeService: (() => Promise<void>) | undefined;
  let build: (
    key: string,
    mode?:
      | 'incident'
      | 'rewind'
      | 'hold'
      | 'shared-hold'
      | 'drift'
      | 'disabled'
      | 'ingestion'
      | 'ingestion-expiry'
      | 'reconciliation-expiry'
      | 'marker-once'
      | 'marker-always'
      | 'source-race',
    scope?: SettlementScope,
  ) => Promise<boolean>;
  const ingestionMaxAge = 900;
  const state = {
    finalizedHeight: 110,
    nowOffset: 0,
    reconciliationOffset: 0,
    mutationRejected: false,
    publications: 0,
  };
  /** What a loss of a fee does. The run before it stays recorded as a success. */
  const loseFee = async () => {
    await treasury.query(
      `INSERT INTO treasury_chain_reorg_events (order_v2_fee_event_id,entry_key,trade_id,tx_hash,block_number,
         stable_block_number,mismatch_reason)
       SELECT id,'lost',order_key,tx_hash,100,110,'BLOCK_HASH_MISMATCH' FROM treasury_order_v2_fee_events LIMIT 1`,
    );
    await treasury.query(
      "UPDATE treasury_ingestion_state SET next_block_number=100 WHERE cursor_name='order_v2_fee_events'",
    );
  };

  const stop = async () => {
    await closeService?.();
    await reader?.end();
    await runtime?.end();
    await treasury?.end();
    await reconciliation?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${treasuryName}"`);
    await admin.query(`DROP DATABASE IF EXISTS "${reconciliationName}"`);
    await admin.query(`DROP ROLE IF EXISTS "${readerRole}"`);
    await admin.query(`DROP ROLE IF EXISTS "${runtimeRole}"`);
    await admin.end();
  };

  const start = async () => {
    await admin.query(`CREATE DATABASE "${treasuryName}"`);
    await admin.query(`CREATE DATABASE "${reconciliationName}"`);
    await admin.query(
      `CREATE ROLE "${readerRole}" LOGIN PASSWORD 'fixture-password' NOSUPERUSER NOBYPASSRLS`,
    );
    await admin.query(
      `CREATE ROLE "${runtimeRole}" LOGIN PASSWORD 'fixture-password' NOSUPERUSER NOBYPASSRLS`,
    );
    treasury = new Pool({
      ...connection,
      database: treasuryName,
      options: '-c app.service_name=treasury',
    });
    runtime = new Pool({
      ...connection,
      database: treasuryName,
      user: runtimeRole,
      password: 'fixture-password',
      application_name: 'snapshot-publication-test',
      options: '-c app.service_name=treasury',
    });
    reconciliation = new Pool({
      ...connection,
      database: reconciliationName,
      options: '-c app.service_name=reconciliation',
    });
    for (const [pool, name] of [
      [treasury, 'treasury'],
      [reconciliation, 'reconciliation'],
    ] as const) {
      await runVersionedMigrations({
        pool,
        serviceName: name,
        manifestPath: path.resolve(__dirname, `../../../${name}/src/database/migrations.json`),
        runtimeDbUser: name === 'treasury' ? runtimeRole : 'postgres',
      });
    }
    await reconciliation.query(`GRANT USAGE ON SCHEMA public TO "${readerRole}"`);
    await reconciliation.query(
      `GRANT SELECT ON reconcile_runs, reconcile_run_trades, reconcile_drifts, reconcile_run_manifests,
        reconcile_order_runs, reconcile_order_containments TO "${readerRole}"`,
    );
    reader = new Pool({
      ...connection,
      database: reconciliationName,
      user: readerRole,
      password: 'fixture-password',
      options: '-c app.service_name=reconciliation',
    });
    // The bulk insert can trigger auto-analyze, whose lock conflicts with
    // publication's NOWAIT check. Control maintenance explicitly in this
    // disposable database so it cannot mask the generation-change tests.
    await treasury.query('ALTER TABLE treasury_ledger_entries SET (autovacuum_enabled = false)');
    await treasury.query(`INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,amount_raw,source_timestamp,created_at,canonicality_state)
      SELECT 'race-'||n,'trade-'||n,'tx-'||n,100,'fee','PLATFORM_FEE','42',TIMESTAMP '2000-01-01',TIMESTAMP '2000-01-01','ORPHANED' FROM generate_series(1,501) n`);
    await treasury.query(
      `UPDATE treasury_ingestion_state SET next_block_number=111,last_ingested_through_block_number=110,last_success_at=NOW() WHERE cursor_name IN ('trade_events','claim_events')`,
    );
    const run = await reconciliation.query(
      "INSERT INTO reconcile_runs (run_key,mode,status) VALUES ('published','ONCE','RUNNING') RETURNING id",
    );
    await reconciliation.query(
      "INSERT INTO reconcile_run_trades (run_id,run_key,trade_id) SELECT $1,'published','trade-'||n FROM generate_series(1,501) n",
      [run.rows[0].id],
    );
    await completeAndSealRun(
      reconciliation,
      'published',
      "UPDATE reconcile_runs SET status='COMPLETED',completed_at=NOW() AT TIME ZONE 'UTC',coverage_from_block=0,coverage_to_block=110,coverage_complete=true WHERE run_key='published'",
    );
    Object.assign(process.env, {
      PORT: '3200',
      DB_HOST: connection.host,
      DB_PORT: String(connection.port),
      DB_NAME: treasuryName,
      DB_USER: connection.user,
      DB_PASSWORD: connection.password,
      INDEXER_GRAPHQL_URL: 'http://127.0.0.1:3100/graphql',
    });
    const { ReconciliationGateService } = await import('../../src/core/reconciliationGate');
    const { TreasuryEligibilityService } = await import('../../src/core/exportEligibility');
    const { TreasuryIngestionFreshnessService } = await import('../../src/core/ingestionFreshness');
    const { listIngestionCursorStates } = await import('../../src/database/queries/ingestion');
    const { ExportSnapshotStore } = await import('../../src/database/exportSnapshotStore');
    const { ExportSnapshotBuilder } = await import('../../src/core/exportSnapshotBuilder');
    closeService = (await import('../../src/database/connection')).closeConnection;
    const service = new ReconciliationGateService({
      pool: reader,
      verifyRun: testRunVerifier,
      orderV2: {
        chainId: 84532,
        escrowAddress: ESCROW,
        codehash: word('e'),
        publicKeys: new Map([['key', orderRunKeys.publicKey]]),
      },
      now: () => new Date(Date.now() + state.reconciliationOffset),
    });
    build = async (key, mode, scope = 'V1') => {
      let reads = 0;
      const freshness = new TreasuryIngestionFreshnessService({
        reader: { listStates: (names) => listIngestionCursorStates(names, runtime) },
        now: () => new Date(Date.now() + state.nowOffset),
        maxAgeSeconds: ingestionMaxAge,
      });
      const eligibility = new TreasuryEligibilityService({
        ...(scope === 'V2'
          ? {
              canonicalityVerifier: alwaysCanonicalVerifier(),
              canonicalityWriter: recordingCanonicalityWriter().writer,
            }
          : {}),
        provider: {
          getBlock: async (tag) => {
            const transactions = await treasury.query(
              "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND application_name='snapshot-publication-test' AND state='idle in transaction'",
            );
            expect(transactions.rows[0].count).toBe('0');
            return {
              number: tag === 'latest' ? 120 : tag === 'safe' ? 115 : state.finalizedHeight,
              hash: `0x${'ab'.repeat(32)}`,
            };
          },
        },
        reconciliationGate: {
          snapshotRunAnchor: (selection) => service.snapshotRunAnchor(selection),
          assessTrades: async (ids, selection) => {
            const result = await service.assessTrades(ids, selection);
            if (++reads === 4) {
              if (mode === 'drift' || mode === 'disabled') {
                if (mode === 'disabled')
                  await reconciliation.query(
                    'ALTER TABLE reconcile_drifts DISABLE TRIGGER reconcile_published_child_guard',
                  );
                try {
                  await reconciliation.query(
                    "INSERT INTO reconcile_drifts (run_id,run_key,trade_id,severity,mismatch_code) SELECT id,run_key,'trade-501','CRITICAL','AMOUNT_MISMATCH' FROM reconcile_runs WHERE run_key='published'",
                  );
                } catch (error) {
                  state.mutationRejected =
                    (error as Error).message === 'reconcile_published_evidence_is_immutable';
                }
              }
              if (mode === 'ingestion')
                await treasury.query(
                  'UPDATE treasury_ingestion_state SET consecutive_failure_count=1',
                );
            }
            return result;
          },
        },
        ingestionFreshness: {
          assess: async (scope, options) => {
            // Only the last check before publication reads through the publishing connection.
            if ((mode === 'hold' || mode === 'shared-hold') && options?.executor)
              await treasury.query(
                `INSERT INTO treasury_order_v2_resolutions
                   (order_v2_fee_event_id,action,finding,reason,evidence_reference,proposed_by)
                 SELECT id,'ESCALATE',$2,'test','test','maker'
                 FROM treasury_order_v2_fee_events WHERE order_key=$1`,
                [
                  word(scope === 'V2' ? '7' : '8'),
                  mode === 'hold' ? 'UNCERTAIN_SIGNING' : 'COMPROMISED_AUTHORITY',
                ],
              );
            if (mode === 'rewind' && options?.executor) await loseFee();
            if (mode === 'incident' && options?.executor)
              await reconciliation.query(
                `INSERT INTO reconcile_order_containments (incident_reference,chain_id,escrow_address,order_key,
                   episode,state,codes,findings,last_reviewed_block)
                 VALUES ('RECON-20261228-0A0B0C0D',84532,$1,$2,1,'CONTAINED','{TEST}','[]',110)`,
                [ESCROW, word('7')],
              );
            return freshness.assess(scope, options);
          },
        },
      });
      const verifyPublication = eligibility.verifyPublicationContext.bind(eligibility);
      eligibility.verifyPublicationContext = async (context, client, clearedOrders) => {
        if (mode === 'ingestion-expiry') state.nowOffset = 901000;
        if (mode === 'reconciliation-expiry') state.reconciliationOffset = 901000;
        if (mode === 'source-race')
          await treasury.query('UPDATE treasury_ledger_entries SET trade_id=trade_id||$1', [
            '-moved',
          ]);
        if (mode === 'marker-once' || mode === 'marker-always') {
          state.publications += 1;
          if (state.publications === 1 || mode === 'marker-always')
            await treasury.query('UPDATE payout_lifecycle_events SET note=note WHERE FALSE');
        }
        await verifyPublication(context, client, clearedOrders);
      };
      // One caller may keep ten exports.
      const caller = `publication-review-${scope}-${mode ?? 'plain'}`;
      const store = new ExportSnapshotStore(runtime);
      const job = await store.create(caller, key, new Date('2001-01-01'), scope);
      try {
        return await new ExportSnapshotBuilder(runtime, eligibility).build(job.id, 6000);
      } catch (error) {
        expect((await store.get(caller, job.id))?.status).toBe('FAILED');
        throw error;
      }
    };

    return { treasury, reconciliation, build, loseFee, state, stop, connection, treasuryName };
  };
  try {
    return await start();
  } catch (error) {
    await stop();
    throw error;
  }
}
