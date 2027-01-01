/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Pool } from 'pg';
import {
  applyTreasuryTestEnv,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;

describePostgres('treasury record history (postgres)', () => {
  jest.setTimeout(120_000);
  let cleanup: () => Promise<void>;
  let queries: typeof import('../src/database/queries');
  let connection: typeof import('../src/database/connection');
  let db: Pool;
  let batchId: number;
  let entryId: number;

  const insert = async (sql: string, values: unknown[] = []) =>
    (await db.query<{ id: number }>(`${sql} RETURNING id`, values)).rows[0].id;

  const addEntry = (key: string) =>
    insert(
      `INSERT INTO treasury_ledger_entries (
         entry_key, trade_id, tx_hash, block_number, event_name, component_type, amount_raw,
         source_timestamp
       ) VALUES ($1, 'trade-1', '0xfee', 5, 'PlatformFeesPaidStage1', 'PLATFORM_FEE', '1000',
         '2026-04-02')`,
      [key],
    );

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_record_history');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    jest.resetModules();
    queries = await import('../src/database/queries');
    connection = await import('../src/database/connection');
    db = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });

    const periodId = await insert(
      `INSERT INTO accounting_periods (period_key, starts_at, ends_at, status, created_by)
       VALUES ('2026-04', '2026-04-01', '2026-05-01', 'OPEN', 'test')`,
    );
    batchId = await insert(
      `INSERT INTO sweep_batches (
         batch_key, accounting_period_id, asset_symbol, status, expected_total_raw,
         matched_sweep_tx_hash, matched_swept_at, created_by
       ) VALUES ('batch-1', $1, 'USDC', 'EXECUTED', '1000', '0xsweep', NOW(), 'maker')`,
      [periodId],
    );
    entryId = await addEntry('entry-1');
    await db.query(
      `INSERT INTO sweep_batch_entries (
         sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by,
         released_by, release_note, created_at, updated_at
       ) VALUES ($1, $2, 'RELEASED', '1000', 'maker', 'checker', 'Wrong period', '2026-04-03',
         '2026-04-04')`,
      [batchId, entryId],
    );
    const conflictId = await insert(
      `INSERT INTO treasury_partner_handoff_conflicts (
         record_type, scope, subject_id, partner_code, retained_status, conflicting_status, detail,
         actor, metadata, observed_at
       ) VALUES ('CONFLICT', 'LEDGER_ENTRY', $1, 'bridge', 'COMPLETED', 'FAILED',
         'Provider contradicted a completion', 'provider', '{"secret":"owner-only"}', '2026-04-05')`,
      [entryId],
    );
    await db.query(
      `INSERT INTO treasury_partner_handoff_conflicts (
         record_type, scope, subject_id, partner_code, retained_status, conflicting_status, detail,
         actor, resolves_conflict_id, approval_reference, observed_at
       ) VALUES ('CORRECTION', 'LEDGER_ENTRY', $1, 'bridge', 'COMPLETED', 'FAILED',
         'Bank statement checked', 'approver', $2, 'FIN-42', '2026-04-06')`,
      [entryId, conflictId],
    );
    await db.query(
      `INSERT INTO treasury_partner_handoff_conflicts (
         record_type, scope, subject_id, partner_code, retained_status, conflicting_status, detail,
         actor, observed_at
       ) VALUES ('CONFLICT', 'SWEEP_BATCH', $1, 'bridge', 'ACKNOWLEDGED', 'FAILED',
         'Batch contradiction', 'provider', '2026-04-07')`,
      [batchId],
    );
  });

  afterAll(async () => {
    await db?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });

  it('tells an entry what happened to it, newest first, with the approved correction', async () => {
    const history = await queries.getTreasuryRecordHistory('entry', entryId);
    expect(
      history!.records.map((row) => [row.kind, row.status, row.otherStatus, row.resolved]),
    ).toEqual([
      ['conflict', 'ACKNOWLEDGED', 'FAILED', false],
      ['correction', 'COMPLETED', 'FAILED', null],
      ['conflict', 'COMPLETED', 'FAILED', true],
      ['release', 'RELEASED', null, null],
      ['allocation', 'ALLOCATED', null, null],
    ]);
    expect(history!.records[1]).toMatchObject({ actor: 'approver', approvalReference: 'FIN-42' });
    expect(history!.records[3]).toMatchObject({ actor: 'checker', detail: 'Wrong period' });
    expect(history!.complete).toBe(true);
    expect(JSON.stringify(history)).not.toContain('owner-only');
  });

  it('keeps the entry conflict out of the batch history', async () => {
    const history = await queries.getTreasuryRecordHistory('batch', batchId);
    expect(history!.records.map((row) => row.kind)).toEqual(['conflict', 'release', 'allocation']);
  });

  it('includes every remaining owner table and callbacks that did not take effect', async () => {
    await queries.upsertPartnerHandoff({
      sweepBatchId: batchId,
      partnerName: 'bridge',
      partnerReference: 'ref-1',
      handoffStatus: 'SUBMITTED',
      evidenceReference: 'receipt-1',
    });
    await queries.upsertPartnerHandoff({
      sweepBatchId: batchId,
      partnerName: 'bridge',
      partnerReference: 'ref-1',
      handoffStatus: 'CREATED',
      evidenceReference: null,
    });
    await db.query(
      `INSERT INTO payout_lifecycle_events (ledger_entry_id, state, actor)
       VALUES ($1, 'PENDING_REVIEW', 'system')`,
      [entryId],
    );
    const { records } = (await queries.getTreasuryRecordHistory('entry', entryId))!;
    expect(records.some((row) => row.kind === 'payout_state')).toBe(true);
    expect(
      records
        .filter((row) => row.kind === 'batch_evidence')
        .map((row) => [row.status, row.applied]),
    ).toEqual(
      expect.arrayContaining([
        ['SUBMITTED', true],
        ['CREATED', false],
      ]),
    );
  });

  it('separates a record without history from a record that does not exist', async () => {
    const quiet = await addEntry('entry-2');
    expect(await queries.getTreasuryRecordHistory('entry', quiet)).toMatchObject({ records: [] });
    expect(await queries.getTreasuryRecordHistory('entry', 999_999)).toBeNull();
    expect(await queries.getTreasuryRecordHistory('batch', 999_999)).toBeNull();
  });
});
