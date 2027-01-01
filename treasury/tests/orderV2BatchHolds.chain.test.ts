/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * One withdrawal pays every order of its batch. So what custody holds for one of them, or for the withdrawal itself,
 * stops the others too, and nothing goes to a payout partner before that withdrawal is proven.
 */
import { mapValidationError } from '../src/api/errorMapping';
import { startOrderV2Books, type OrderV2Books } from './helpers/orderV2Books';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;
const HELD = /held for custody and security/;
const NOT_WITHDRAWN = /fee is still in the escrow/;

suite('batches of several order escrow V2 fees (postgres)', () => {
  jest.setTimeout(180_000);
  let books: OrderV2Books;
  beforeAll(async () => {
    books = await startOrderV2Books('treasury_order_v2_batches');
  });
  afterAll(() => books?.stop());

  const handToPartner = (ledgerEntryId: number) =>
    books.queries.upsertTreasuryPartnerHandoff({
      ledgerEntryId,
      partnerCode: 'bridge',
      handoffReference: `handoff-${ledgerEntryId}`,
      partnerStatus: 'SUBMITTED',
      actor: 'operator',
      initiatedAt: new Date('2027-01-01'),
    });
  const hold = (feeEventId: number) =>
    books.propose(feeEventId, 'ESCALATE', { finding: 'UNAUTHORIZED_WITHDRAWAL' });

  it('stops the money of every order when one order of the batch is held', async () => {
    const { executedBatch, pay, decide, queries, rail, periodId, closeBatch } = books;
    const [suspect, neighbour] = [await books.newFee(), await books.newFee()];
    const { batch } = await executedBatch('two orders', suspect.fee.id, neighbour.fee.id);
    const [entry, second] = neighbour.entries;
    await queries.upsertPartnerHandoff({
      sweepBatchId: batch.id,
      partnerName: 'bridge',
      partnerReference: 'two orders',
      handoffStatus: 'COMPLETED',
      evidenceReference: 'receipt',
    });
    await queries.updateSweepBatchStatus({
      batchId: batch.id,
      status: 'HANDED_OFF',
      actor: 'executor',
      finalizedSweepEvidence: await rail.matcher.revalidateMatchedBatch(batch.id),
    });
    await pay(entry.id);
    await queries.upsertBankPayoutConfirmation({
      ledgerEntryId: entry.id,
      payoutReference: null,
      bankReference: 'two orders',
      bankState: 'CONFIRMED',
      confirmedAt: new Date(),
      source: 'bank',
      actor: 'operations',
      failureCode: null,
      evidenceReference: 'receipt',
      metadata: {},
    });
    const { id: finding } = await hold(suspect.fee.id);

    const ids = neighbour.entries.map(({ id }) => id);
    expect(await queries.listHeldOrderV2Entries(ids)).toEqual(new Set(ids));
    await expect(pay(entry.id, ['EXTERNAL_EXECUTION_CONFIRMED'])).rejects.toThrow(HELD);
    await expect(pay(second.id)).rejects.toThrow(HELD);
    await expect(handToPartner(second.id)).rejects.toThrow(HELD);
    await expect(
      queries.createRevenueRealization({
        ledgerEntryId: entry.id,
        accountingPeriodId: periodId,
        sweepBatchId: batch.id,
        actor: 'finance',
        finalizedSweepEvidence: await rail.matcher.revalidateMatchedBatch(batch.id),
        reconciliationBinding: { runKey: 'run', coverageToBlock: 10_000_000, entryBlockNumber: 0 },
      }),
    ).rejects.toThrow(HELD);
    await expect(closeBatch(batch.id)).rejects.toThrow(HELD);

    await decide(finding, 'REJECTED');
    expect(await queries.listHeldOrderV2Entries(ids)).toEqual(new Set());
    await pay(entry.id, ['EXTERNAL_EXECUTION_CONFIRMED']);
    await pay(second.id);
    await handToPartner(second.id);
  });

  it('holds a batch from the moment that its withdrawal is held, also before anybody matches it', async () => {
    const { chain, approvedBatch, sweep, read, eventOf, match, pay, decide, queries } = books;
    const { fee, entries } = await books.newFee();
    const batch = await approvedBatch('held before the match', fee.id);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    const { id: finding } = await hold((await eventOf(swept.receipt.hash)).id);

    const ids = entries.map(({ id }) => id);
    expect(await queries.listHeldOrderV2Entries(ids)).toEqual(new Set(ids));
    await expect(pay(ids[0], ['READY_FOR_EXTERNAL_HANDOFF'])).rejects.toThrow(HELD);
    const { authorizeSweepExecution } =
      await import('../src/database/queries/sweepBatchTransitions');
    await expect(authorizeSweepExecution(batch.id, 'executor')).rejects.toThrow(HELD);
    await expect(match(batch, swept)).rejects.toThrow(HELD);

    await decide(finding, 'REJECTED');
    await match(batch, swept);
    await pay(ids[0]);
  });

  it('gives nothing to a partner while the escrow still has the fee', async () => {
    const { approvedBatch, pay, proveEntries } = books;
    const { fee, entries } = await books.newFee();
    await proveEntries();
    const [entry] = entries;
    await pay(entry.id, ['READY_FOR_EXTERNAL_HANDOFF']);
    const refused = async () => {
      const awaiting = pay(entry.id, ['AWAITING_EXTERNAL_CONFIRMATION']);
      await expect(awaiting).rejects.toThrow(NOT_WITHDRAWN);
      expect(mapValidationError(await awaiting.catch((error) => error), 'failed')).toMatchObject({
        statusCode: 409,
        body: { error: 'OrderV2Blocked' },
      });
      await expect(handToPartner(entry.id)).rejects.toThrow(NOT_WITHDRAWN);
    };
    await refused();
    await approvedBatch('only approved', fee.id);
    await refused();
  });

  it('counts a partner handoff as use of the fee, whatever happens to its batch', async () => {
    const { executedBatch, mineAgain, eventOf, propose, decide, proveEntries, entriesOf } = books;
    const { database, approvedBatch, pay } = books;
    const { before, released, signedRelease, fee, entries } = await books.newFee();
    const { batch } = await executedBatch('given to a partner', fee.id);
    for (const { id } of entries) await handToPartner(id);
    // The same request again is answered with the first handoff.
    expect(await handToPartner(entries[0].id)).toMatchObject({ created: false });
    // No route releases an executed batch. The handoff alone must be enough.
    await database.query(
      "UPDATE sweep_batch_entries SET allocation_status = 'RELEASED' WHERE sweep_batch_id = $1",
      [batch.id],
    );
    const { id: reversal } = await propose(fee.id, 'REVERSE');
    await expect(decide(reversal)).rejects.toThrow(
      'A fee that a sweep batch or a payout partner has cannot be reversed',
    );
    // The database refuses it too, with an approval in place.
    const owner = await database.connect();
    await owner.query('BEGIN');
    await owner.query(
      "INSERT INTO treasury_order_v2_resolution_decisions (resolution_id, decision, decided_by) VALUES ($1, 'APPROVED', 'test')",
      [reversal],
    );
    await expect(
      owner.query(
        'UPDATE treasury_ledger_entries SET reversed_by_resolution_id = $2 WHERE id = $1',
        [entries[0].id, reversal],
      ),
    ).rejects.toThrow(/payout partner has cannot be reversed/);
    await owner.query('ROLLBACK');
    owner.release();

    await mineAgain(before, signedRelease);
    const moved = await eventOf(released.hash);
    await decide((await propose(moved.id, 'RESTORE')).id);
    await proveEntries();
    const [again] = await entriesOf(moved.id);
    await expect(approvedBatch('second handoff', moved.id)).rejects.toThrow(/was used before/);
    await expect(pay(again.id)).rejects.toThrow(/was used before/);
  });

  it('puts a fee only in a batch whose name on chain is recorded', async () => {
    const { database, queries, periodId } = books;
    const { entries } = await books.newFee();
    const { id: batchId } = await queries.createSweepBatch({
      batchKey: 'no name',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: entries[0].amount_raw,
      createdBy: 'maker',
    });
    await expect(
      database.query(
        `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, entry_amount_raw, allocation_status, allocated_by)
         VALUES ($1, $2, $3, 'ALLOCATED', 'maker')`,
        [batchId, entries[0].id, entries[0].amount_raw],
      ),
    ).rejects.toThrow(/has no name on chain/);
  });

  it('gives the service no way to change what was handed out', async () => {
    const { pool } = await import('../src/database/connection');
    for (const table of [
      'treasury_ledger_entries',
      'payout_lifecycle_events',
      'treasury_partner_handoffs',
      'sweep_batch_entries',
    ])
      await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow(/permission denied/);
    await expect(
      pool.query("UPDATE payout_lifecycle_events SET state = 'CANCELLED'"),
    ).rejects.toThrow(/append-only/);
  });

  it('lets the service lock what an export of either version reads', async () => {
    const { pool } = await import('../src/database/connection');
    const { captureQuiescentSourceGeneration } =
      await import('../src/database/exportSnapshotVerification');
    for (const scope of ['V1', 'V2'] as const)
      expect(await captureQuiescentSourceGeneration(pool, scope)).toEqual(expect.any(String));
  });
});
