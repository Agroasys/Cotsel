/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * After a rollback this release works on books that hold fees of order escrow V2 and findings of custody. It leaves
 * the fees to the release that knows them, and respects every hold.
 */
import { Pool } from 'pg';
import {
  applyTreasuryTestEnv,
  markSeededEntryCanonical,
  provisionTreasuryDatabase,
  runPostgresIntegrationTests,
} from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;
const ORDER = `0x${'1'.repeat(64)}`;
const ESCROW = `0x${'11'.repeat(20)}`;

describePostgres('this release on books with order escrow V2', () => {
  jest.setTimeout(120_000);
  let cleanup: () => Promise<void>;
  let queries: typeof import('../src/database/queries');
  let connection: typeof import('../src/database/connection');
  let transitions: typeof import('../src/database/queries/sweepBatchTransitions');
  let assessEntries: import('../src/core/exportEligibility').TreasuryEligibilityService['assessEntries'];
  let appendState: (entryId: number, state: string) => Promise<{ status: number; body: unknown }>;
  let database: Pool;
  let next = 0;

  beforeAll(async () => {
    const provisioned = await provisionTreasuryDatabase('treasury_rollback');
    cleanup = provisioned.cleanup;
    applyTreasuryTestEnv(provisioned.dbName);
    jest.resetModules();
    queries = await import('../src/database/queries');
    connection = await import('../src/database/connection');
    transitions = await import('../src/database/queries/sweepBatchTransitions');
    const { TreasuryEligibilityService } = await import('../src/core/exportEligibility');
    const eligibility = new TreasuryEligibilityService({ provider: null });
    assessEntries = eligibility.assessEntries.bind(eligibility);
    const { TreasuryController } = await import('../src/api/controller');
    const controller = new TreasuryController();
    appendState = async (entryId, state) => {
      const answer = { status: 0, body: null as unknown };
      const res = {
        status: (status: number) => Object.assign(res, { statusCode: status }),
        statusCode: 0,
        json: (body: unknown) => Object.assign(answer, { status: res.statusCode, body }),
      };
      await controller.appendState(
        { params: { entryId: String(entryId) }, body: { state }, headers: {} } as never,
        res as never,
      );
      return answer;
    };
    database = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      database: provisioned.dbName,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
  });
  afterAll(async () => {
    await database?.end();
    await connection?.closeConnection();
    await cleanup?.();
  });
  beforeEach(() =>
    database.query(`TRUNCATE treasury_order_v2_fee_events, treasury_ledger_entries, sweep_batches,
      accounting_periods, treasury_partner_handoffs, partner_handoffs, partner_handoff_events, treasury_export_jobs
      CASCADE`),
  );

  /** An approved batch with one fee, and a finding of custody on its order or on the shared authority. */
  const approvedBatch = async (version: 'V1' | 'V2') => {
    const suffix = String((next += 1));
    const { entry } = await queries.upsertLedgerEntryWithInitialState({
      entryKey: `entry-${suffix}`,
      tradeId: version === 'V2' ? ORDER : suffix,
      txHash: `0x${suffix.padStart(64, '0')}`,
      blockNumber: 900,
      blockHash: `0x${'9'.repeat(64)}`,
      logIndex: next,
      logAddress: ESCROW,
      logIdentityHash: 'a'.repeat(64),
      eventName: 'fee',
      componentType: 'PLATFORM_FEE',
      amountRaw: '50',
      sourceTimestamp: new Date('2026-04-16'),
      metadata: {},
    });
    if (version === 'V2')
      await database.query(
        'UPDATE treasury_ledger_entries SET order_v2_fee_event_id = $2 WHERE id = $1',
        [entry.id, await feeEvent()],
      );
    await markSeededEntryCanonical(queries, entry);
    const period = await queries.createAccountingPeriod({
      periodKey: `period-${suffix}`,
      startsAt: new Date('2026-04-01'),
      endsAt: new Date('2026-07-01'),
      createdBy: 'maker',
    });
    const batch = await queries.createSweepBatch({
      batchKey: `batch-${suffix}`,
      accountingPeriodId: period.id,
      assetSymbol: 'USDC',
      expectedTotalRaw: '50',
      payoutReceiverAddress: ESCROW,
      createdBy: 'maker',
    });
    if (version === 'V2')
      await database.query('UPDATE sweep_batches SET order_v2_reference = $2 WHERE id = $1', [
        batch.id,
        `0x${'b'.repeat(64)}`,
      ]);
    await queries.addSweepBatchEntry({
      sweepBatchId: batch.id,
      ledgerEntryId: entry.id,
      allocatedBy: 'maker',
    });
    await queries.updateSweepBatchStatus({
      batchId: batch.id,
      status: 'PENDING_APPROVAL',
      actor: 'maker',
    });
    await queries.updateSweepBatchStatus({
      batchId: batch.id,
      status: 'APPROVED',
      actor: 'checker',
    });
    return { entryId: entry.id, batchId: batch.id };
  };
  const feeEvent = async () => {
    const result = await database.query(
      `INSERT INTO treasury_order_v2_fee_events (chain_id, escrow_address, event_name, order_key, amount_raw,
         disposition, tx_hash, log_index, log_identity_hash, block_number, block_hash, occurred_at)
       VALUES (31337, $1, 'OriginReleased', $2, '50', 'BOOKED', $3, 0, repeat('d', 64), 900, $4, NOW()) RETURNING id`,
      [ESCROW, ORDER, ORDER, ORDER],
    );
    return result.rows[0].id as number;
  };
  const find = async (finding: string) => {
    const known = await database.query('SELECT id FROM treasury_order_v2_fee_events LIMIT 1');
    await database.query(
      `INSERT INTO treasury_order_v2_resolutions (order_v2_fee_event_id, action, finding, reason,
         evidence_reference, proposed_by)
       VALUES ($1, 'ESCALATE', $2, 'test', 'case', 'maker')`,
      [known.rows[0]?.id ?? (await feeEvent()), finding],
    );
  };
  const execute = (batchId: number) => transitions.readApprovedSweepExecution(batchId, 'executor');
  const handOver = (ledgerEntryId: number) =>
    queries.upsertTreasuryPartnerHandoff({
      ledgerEntryId,
      partnerCode: 'bridge',
      handoffReference: `handoff-${ledgerEntryId}`,
      partnerStatus: 'SUBMITTED',
      actor: 'maker',
      initiatedAt: new Date(),
    } as never);
  const reasonsOf = async (entryId: number) => {
    const entries = await queries.getLedgerEntries({ limit: 10, offset: 0 });
    return (await assessEntries(entries)).get(entryId)?.blockedReasons ?? [];
  };
  const HELD = 'held for custody and security';

  it('works on version 1 as before when a finding is about one order of version 2', async () => {
    const { entryId, batchId } = await approvedBatch('V1');
    await find('UNCERTAIN_SIGNING');
    expect((await reasonsOf(entryId)).join()).not.toContain(HELD);
    expect(await execute(batchId)).toMatchObject({ amountRaw: '50' });
    expect((await handOver(entryId)).created).toBe(true);
  });

  it('stops the money of version 1 while the shared authority is in doubt', async () => {
    const { entryId, batchId } = await approvedBatch('V1');
    await find('COMPROMISED_AUTHORITY');
    expect((await reasonsOf(entryId)).join()).toContain(HELD);
    await expect(execute(batchId)).rejects.toThrow(HELD);
    await expect(handOver(entryId)).rejects.toThrow(HELD);
    await expect(
      queries.appendPayoutState({ ledgerEntryId: entryId, state: 'READY_FOR_EXTERNAL_HANDOFF' }),
    ).rejects.toThrow(HELD);
  });

  it.each([
    ['V1', 'COMPROMISED_AUTHORITY', HELD],
    ['V2', null, 'this release does not service'],
  ] as const)(
    'records what a partner reports about a %s batch, and does not act on it',
    async (version, finding, refusal) => {
      const { batchId } = await approvedBatch(version);
      await database.query(
        `UPDATE sweep_batches SET status = 'EXECUTED', matched_sweep_tx_hash = '0x1', matched_swept_at = NOW()
         WHERE id = $1`,
        [batchId],
      );
      if (finding) await find(finding);
      for (const handoffStatus of ['SUBMITTED', 'COMPLETED'] as const)
        await expect(
          queries.upsertPartnerHandoff({
            sweepBatchId: batchId,
            partnerName: 'bridge',
            partnerReference: 'reference',
            handoffStatus,
            evidenceReference: 'receipt',
          }),
        ).rejects.toThrow(refusal);
      const stored = await database.query(
        `SELECT (SELECT count(*)::int FROM partner_handoffs) AS handoffs,
                ARRAY(SELECT handoff_status || ':' || applied FROM partner_handoff_events ORDER BY id) AS events`,
      );
      expect(stored.rows[0]).toEqual({
        handoffs: 0,
        events: ['SUBMITTED:false', 'COMPLETED:false'],
      });
    },
  );

  it('publishes no export of version 1 that was judged before a finding about the shared authority', async () => {
    const { entryId } = await approvedBatch('V1');
    const { capturedSourcesMatch, readSourceGeneration } =
      await import('../src/database/exportSnapshotVerification');
    const cutoff = new Date('2100-01-01');
    const job = await database.query(
      `INSERT INTO treasury_export_jobs (id, caller_id, idempotency_key_hash, request_hash, cutoff, status, attempt, access_expires_at)
       VALUES (gen_random_uuid(), 'test', $1, $1, $2, 'BUILDING', 1, NOW() + interval '1 hour') RETURNING id`,
      ['a'.repeat(64), cutoff],
    );
    await database.query(
      `INSERT INTO treasury_export_rows (job_id, attempt, position, ledger_entry_id, captured_row, source_evidence, eligibility)
       SELECT $1, 1, 0, e.id, to_jsonb(e), jsonb_build_object('payout', to_jsonb(p), 'bank', NULL),
              '{"eligibleForPayout": true, "canonicalityState": "CANONICAL"}'
       FROM treasury_ledger_entries e JOIN payout_lifecycle_events p ON p.ledger_entry_id = e.id WHERE e.id = $2`,
      [job.rows[0].id, entryId],
    );
    const matches = () => capturedSourcesMatch(database as never, job.rows[0].id, 1, cutoff);
    const generation = await readSourceGeneration(database as never);
    expect(await matches()).toBe(true);
    await find('COMPROMISED_AUTHORITY');
    expect(await matches()).toBe(false);
    expect(await readSourceGeneration(database as never)).not.toBe(generation);
  });

  it('leaves the fees of version 2 alone, also after their withdrawal', async () => {
    const { entryId, batchId } = await approvedBatch('V2');
    const OTHER_RELEASE = 'this release does not service';
    await expect(execute(batchId)).rejects.toThrow(OTHER_RELEASE);
    await database.query("UPDATE sweep_batches SET status = 'EXECUTED' WHERE id = $1", [batchId]);
    await expect(handOver(entryId)).rejects.toThrow(OTHER_RELEASE);
    for (const state of ['READY_FOR_EXTERNAL_HANDOFF', 'CANCELLED'])
      expect(await appendState(entryId, state)).toEqual({
        status: 409,
        body: expect.objectContaining({ message: expect.stringContaining(OTHER_RELEASE) }),
      });
  });
});
