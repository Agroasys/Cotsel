import { randomBytes, randomUUID, sign } from 'node:crypto';
import { Pool } from 'pg';
import { manifestBytes } from '@agroasys/shared-db/reconciliationEvidence';
import type { OrderRunManifest } from '@agroasys/shared-db/orderRunEvidence';
import {
  ESCROW,
  orderRunKeys,
  startExportPublication,
  word,
  type ExportPublication,
} from './helpers/exportPublication';

const describePostgres = process.env.TREASURY_POSTGRES_TESTS === 'true' ? describe : describe.skip;
describePostgres('snapshot evidence publication across databases', () => {
  let publication: ExportPublication;
  let treasury: Pool;
  let reconciliation: Pool;
  let build: ExportPublication['build'];
  let loseFee: ExportPublication['loseFee'];
  let state: ExportPublication['state'];
  beforeAll(async () => {
    publication = await startExportPublication();
    ({ treasury, reconciliation, build, loseFee, state } = publication);
  }, 60000);
  afterAll(() => publication?.stop());

  test('blocks a first-batch drift mutation while publishing 501 retained decisions', async () => {
    expect(await build('immutable', 'drift')).toBe(true);
    expect(state.mutationRejected).toBe(true);
    const result = await treasury.query(
      "SELECT count(*) FROM treasury_export_rows WHERE eligibility->'reconciliationEvidence'->>'status'='CLEAR'",
    );
    expect(result.rows[0].count).toBe('501');
  });

  test('fails when a publication guard is disabled after an earlier batch was checked', async () => {
    try {
      await expect(build('disabled', 'disabled')).rejects.toThrow(
        'Reconciliation evidence is unavailable or incomplete',
      );
    } finally {
      await reconciliation.query("DELETE FROM reconcile_drifts WHERE run_key='published'");
      await reconciliation.query(
        'ALTER TABLE reconcile_drifts ENABLE TRIGGER reconcile_published_child_guard',
      );
    }
  });

  test('rejects ingestion changes after the last per-batch freshness read', async () => {
    try {
      await expect(build('ingestion', 'ingestion')).rejects.toThrow(
        'Ingestion evidence changed or became stale',
      );
    } finally {
      await treasury.query('UPDATE treasury_ingestion_state SET consecutive_failure_count=0');
    }
  });

  test('keeps order escrow V2 fees out of the export, says so, and exports version 1 unchanged', async () => {
    const exported = async () => {
      const job = await treasury.query(
        "SELECT * FROM treasury_export_jobs WHERE status='COMPLETE' ORDER BY completed_at DESC LIMIT 1",
      );
      const rows = await treasury.query(
        'SELECT ledger_entry_id, captured_row, position FROM treasury_export_rows WHERE job_id=$1 ORDER BY position',
        [job.rows[0].id],
      );
      return { job: job.rows[0], rows: rows.rows };
    };
    expect(await build('before-v2')).toBe(true);
    const before = await exported();
    const event =
      await treasury.query(`INSERT INTO treasury_order_v2_fee_events (chain_id,escrow_address,event_name,order_key,
        amount_raw,disposition,tx_hash,log_index,log_identity_hash,block_number,block_hash,occurred_at)
      VALUES (84532,'0x'||repeat('e2',20),'OriginReleased','0x'||repeat('1',64),'17','BOOKED','0x'||repeat('2',64),0,
        repeat('3',64),100,'0x'||repeat('4',64),TIMESTAMP '2000-01-01') RETURNING id`);
    await treasury.query(
      `INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,
        amount_raw,source_timestamp,created_at,order_v2_fee_event_id)
      VALUES ('v2','0x'||repeat('1',64),'0x'||repeat('2',64),100,'OriginReleased','PLATFORM_FEE','17',
        TIMESTAMP '2000-01-01',TIMESTAMP '2000-01-01',$1)`,
      [event.rows[0].id],
    );
    await treasury.query(`INSERT INTO treasury_order_v2_fee_events (chain_id,escrow_address,event_name,order_key,
        amount_raw,disposition,quarantine_reason,tx_hash,log_index,log_identity_hash,block_number,block_hash,occurred_at,created_at)
      VALUES (84532,'0x'||repeat('e2',20),'DisputeSettled','0x'||repeat('5',64),'5','QUARANTINED','test','0x'||repeat('6',64),0,
        repeat('3',64),100,'0x'||repeat('4',64),TIMESTAMP '2000-01-01',TIMESTAMP '2000-01-01')`);
    // This one left the chain, so the escrow does not hold it.
    await treasury.query(`INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,
        component_type,amount_raw,source_timestamp,created_at,order_v2_fee_event_id,canonicality_state)
      SELECT 'v2-orphaned',trade_id,tx_hash,block_number,event_name,'LOGISTICS','9',source_timestamp,created_at,
        order_v2_fee_event_id,'ORPHANED' FROM treasury_ledger_entries WHERE entry_key='v2'`);
    try {
      expect(await build('with-v2')).toBe(true);
      const after = await exported();
      expect(after.rows).toEqual(before.rows);
      expect(after.job).toMatchObject({
        candidate_count: before.job.candidate_count,
        candidate_amount_raw: before.job.candidate_amount_raw,
      });
      expect(before.job.reconciliation_context.omittedOrderV2).toEqual({
        entryCount: '0',
        entryAmountRaw: '0',
        quarantinedFeeCount: '0',
        quarantinedFeeAmountRaw: '0',
      });
      expect(after.job.reconciliation_context.omittedOrderV2).toEqual({
        entryCount: '1',
        entryAmountRaw: '17',
        quarantinedFeeCount: '1',
        quarantinedFeeAmountRaw: '5',
      });
    } finally {
      await treasury.query(
        'DELETE FROM treasury_ledger_entries WHERE order_v2_fee_event_id IS NOT NULL',
      );
    }
  });

  test('exports order escrow V2 with its own signed run, and shows an order that is not reconciled', async () => {
    const [clear, refused] = [word('7'), word('8')];
    for (const [orderKey, amount] of [
      [clear, '17'],
      [refused, '23'],
    ])
      await treasury.query(
        `WITH event AS (
           INSERT INTO treasury_order_v2_fee_events (chain_id,escrow_address,event_name,order_key,amount_raw,
             disposition,tx_hash,log_index,log_identity_hash,block_number,block_hash,occurred_at)
           VALUES (84532,$1,'OriginReleased',$2,$3,'BOOKED',$2,0,repeat('3',64),100,'0x'||repeat('4',64),
             TIMESTAMP '2000-01-01') RETURNING *)
         INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,
           amount_raw,source_timestamp,created_at,order_v2_fee_event_id,log_address,block_hash,log_index,log_identity_hash,
           canonicality_state,canonicality_verified_at)
         SELECT 'v2-'||order_key,order_key,tx_hash,100,event_name,'PLATFORM_FEE',amount_raw,occurred_at,occurred_at,id,
           escrow_address,block_hash,0,log_identity_hash,'CANONICAL',NOW() FROM event`,
        [ESCROW, orderKey, amount],
      );
    const publish = async (changes: Partial<OrderRunManifest> = {}) => {
      const finishedAt = new Date();
      const runKey = `order-run-${randomBytes(4).toString('hex')}`;
      const manifest: OrderRunManifest = {
        schemaVersion: 'cotsel.order-escrow-v2-run.v1',
        runKey,
        keyId: 'key',
        chainId: '84532',
        escrowAddress: ESCROW,
        completedAt: finishedAt.toISOString(),
        coverageComplete: true,
        codehash: word('e'),
        deploymentBlock: 5,
        checkpoint: { number: 110, hash: word('c') },
        checkpointAt: finishedAt.toISOString(),
        treasuryAccrued: '40',
        fundingExport: {
          exportId: randomUUID(),
          service: 'agroasys-backend',
          keyId: 'application-key',
          version: 'version-1',
          createdAt: finishedAt.toISOString(),
          cutoff: finishedAt.toISOString(),
          recordCount: 3,
          recordsDigest: 'f'.repeat(64),
        },
        orders: [
          { orderKey: clear, result: 'reconciled' },
          { orderKey: refused, result: 'missing_binding' },
        ],
        gaps: [],
        containedOrders: [],
        ...changes,
      };
      const { exportId } = manifest.fundingExport;
      await reconciliation.query(
        `INSERT INTO reconcile_order_funding_exports
           (export_id,chain_id,escrow_address,cutoff,records_digest,record_count,key_id)
         VALUES ($1,84532,$2,clock_timestamp(),$3,0,'application-key')`,
        [exportId, ESCROW, 'f'.repeat(64)],
      );
      await reconciliation.query(
        `INSERT INTO reconcile_order_runs (run_key,chain_id,escrow_address,status,lease_owner,lease_expires_at,
           finished_at,manifest,signature,key_id,export_id)
         VALUES ($1,84532,$2,'COMPLETED','test',NOW(),$3,$4,$5,'key',$6)`,
        [
          runKey,
          ESCROW,
          finishedAt,
          JSON.stringify(manifest),
          sign('sha256', manifestBytes(manifest), orderRunKeys.privateKey).toString('base64'),
          exportId,
        ],
      );
      return runKey;
    };
    const setCursor = (age: string) =>
      treasury.query(
        `INSERT INTO treasury_ingestion_state (cursor_name,next_block_number,last_ingested_through_block_number,last_success_at)
         VALUES ('order_v2_fee_events',111,110,NOW()-$1::interval)
         ON CONFLICT (cursor_name) DO UPDATE SET last_success_at=EXCLUDED.last_success_at,next_block_number=111`,
        [age],
      );
    try {
      await setCursor('1 hour');
      await publish();
      await expect(build('v2-stale', undefined, 'V2')).rejects.toThrow('Ingestion evidence');

      await setCursor('0 seconds');
      await publish({ coverageComplete: false });
      await expect(build('v2-gaps', undefined, 'V2')).rejects.toThrow('Reconciliation evidence');

      const runKey = await publish();
      // A fee left the chain, and its blocks were not read again yet. Payouts are judged entry by entry and go on.
      await loseFee();
      await expect(build('v2-lost', undefined, 'V2')).rejects.toThrow('Ingestion evidence');
      await setCursor('0 seconds');
      state.finalizedHeight = 111;
      try {
        await expect(build('v2-return-window', undefined, 'V2')).rejects.toThrow(
          'Ingestion evidence',
        );
      } finally {
        state.finalizedHeight = 110;
      }
      await expect(build('v2-loses', 'rewind', 'V2')).rejects.toThrow('Ingestion evidence');
      await setCursor('0 seconds');
      expect(await build('v2', undefined, 'V2')).toBe(true);
      const job = await treasury.query(
        "SELECT * FROM treasury_export_jobs WHERE status='COMPLETE' AND scope='V2'",
      );
      expect(job.rows).toEqual([
        expect.objectContaining({
          candidate_count: '2',
          candidate_amount_raw: '40',
          reconciliation_context: expect.objectContaining({
            runKey,
            omittedOrderV2: expect.objectContaining({ entryCount: '0' }),
            setAside: {
              orphanedCount: '0',
              orphanedAmountRaw: '0',
              blockedCount: '1',
              blockedAmountRaw: '23',
              reversedCount: '0',
              reversedAmountRaw: '0',
            },
          }),
        }),
      ]);
      const rows = await treasury.query(
        `SELECT captured_row->>'trade_id' AS key, eligibility->'eligibleForPayout' AS payable,
                eligibility->'blockedReasons' AS reasons
         FROM treasury_export_rows WHERE job_id=$1 ORDER BY key`,
        [job.rows[0].id],
      );
      expect(rows.rows).toEqual([
        { key: clear, payable: true, reasons: [] },
        { key: refused, payable: false, reasons: [expect.stringContaining('missing_binding')] },
      ]);
      await expect(
        treasury.query(
          "UPDATE treasury_export_jobs SET scope='V1' WHERE status='FAILED' AND scope='V2'",
        ),
      ).rejects.toThrow('identity_is_immutable');

      await treasury.query(
        `WITH gone AS (UPDATE treasury_order_v2_fee_events SET orphaned_at=NOW() WHERE order_key=$1)
         UPDATE treasury_ledger_entries SET canonicality_state='ORPHANED' WHERE trade_id=$1`,
        [refused],
      );
      expect(await build('v2-orphaned', undefined, 'V2')).toBe(true);
      const orphaned = await treasury.query(
        "SELECT reconciliation_context->'setAside' AS amounts FROM treasury_export_jobs WHERE status='COMPLETE' AND scope='V2' ORDER BY completed_at DESC LIMIT 1",
      );
      expect(orphaned.rows[0].amounts).toMatchObject({
        orphanedAmountRaw: '23',
        blockedAmountRaw: '0',
      });

      // A decision that is written during the publication is not missed.
      await expect(build('v2-hold', 'hold', 'V2')).rejects.toThrow(
        'Captured ledger sources changed',
      );

      await expect(build('v2-incident', 'incident', 'V2')).rejects.toThrow(
        'Reconciliation evidence changed',
      );

      // Neither the stopped feed nor the decisions of version 2 hold version 1.
      await setCursor('1 hour');
      expect(await build('v1-beside-blocked-v2', 'hold')).toBe(true);
      // They share one authority. A finding about that stops version 1 too.
      await expect(build('v1-shared-hold', 'shared-hold')).rejects.toThrow(
        'Captured ledger sources changed',
      );
    } finally {
      await treasury.query(
        'DELETE FROM treasury_ledger_entries WHERE order_v2_fee_event_id IS NOT NULL',
      );
    }
  });

  test.each([
    ['financial writer', 'LOCK TABLE treasury_ledger_entries IN ROW EXCLUSIVE MODE'],
    ['maintenance', 'ANALYZE treasury_ledger_entries'],
  ])('never waits on %s during publication', async (writer, statement) => {
    const writerPool = new Pool({
      ...publication.connection,
      database: publication.treasuryName,
    });
    const blocker = await writerPool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(statement);
      await expect(build('busy-' + writer.replace(' ', '-'))).rejects.toThrow(
        /could not obtain lock/,
      );
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await writerPool.end();
    }
  });
  test('rechecks ingestion age after the full source comparison', async () => {
    try {
      await expect(build('ingestion-expiry', 'ingestion-expiry')).rejects.toThrow(/stale/);
    } finally {
      state.nowOffset = 0;
    }
  });
  test('rechecks reconciliation age after the full source comparison', async () => {
    try {
      await expect(build('reconciliation-expiry', 'reconciliation-expiry')).rejects.toThrow(
        /stale|unavailable or incomplete/,
      );
    } finally {
      state.reconciliationOffset = 0;
    }
  });
  test('publishes beside one write that does not change its rows, and gives up when they never stop', async () => {
    state.publications = 0;
    expect(await build('marker-once', 'marker-once')).toBe(true);
    expect(state.publications).toBe(2);
    state.publications = 0;
    await expect(build('marker-always', 'marker-always')).rejects.toThrow(
      'Captured ledger sources changed',
    );
    expect(state.publications).toBe(3);
  });
  test('rejects a source write between the comparison and publication locks', async () => {
    await expect(build('source-race', 'source-race')).rejects.toThrow(
      'Captured ledger sources changed',
    );
  });
});
