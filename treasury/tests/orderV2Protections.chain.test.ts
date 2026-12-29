/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A custody hold stops every step of the money, a fee is used once whatever happened to its block, and a batch whose
 * blocks moved can still be finished.
 */
import { isCallerSafeError } from '@agroasys/shared-http';
import { startOrderV2Books, type OrderV2Books } from './helpers/orderV2Books';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;
const HELD = /held for custody and security/;

suite('protections of order escrow V2 fees (postgres)', () => {
  jest.setTimeout(180_000);
  let books: OrderV2Books;
  beforeAll(async () => {
    books = await startOrderV2Books('treasury_order_v2_protect');
  });
  afterAll(() => books?.stop());

  const newFee = () => books.newFee();
  const mineAgain: OrderV2Books['mineAgain'] = (...args) => books.mineAgain(...args);
  const pay: OrderV2Books['pay'] = (...args) => books.pay(...args);

  const executed = async (key: string, feeEventId: number) => {
    const { chain, approvedBatch, sweep, read, match, eventOf } = books;
    const batch = await approvedBatch(key, feeEventId);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    await match(batch, swept);
    return { batch, swept, withdrawal: await eventOf(swept.receipt.hash) };
  };
  const partner = (sweepBatchId: number, handoffStatus: 'SUBMITTED' | 'COMPLETED' = 'COMPLETED') =>
    books.queries.upsertPartnerHandoff({
      sweepBatchId,
      partnerName: 'bridge',
      partnerReference: `reference-${sweepBatchId}`,
      handoffStatus,
      evidenceReference: `receipt-${sweepBatchId}`,
    });
  const bank = (ledgerEntryId: number) =>
    books.queries.upsertBankPayoutConfirmation({
      ledgerEntryId,
      payoutReference: null,
      bankReference: `bank-${ledgerEntryId}`,
      bankState: 'CONFIRMED',
      confirmedAt: new Date(),
      source: 'bank',
      actor: 'operations',
      failureCode: null,
      evidenceReference: 'receipt',
      metadata: {},
    });
  const handOff = async (batchId: number) =>
    books.queries.updateSweepBatchStatus({
      batchId,
      status: 'HANDED_OFF',
      actor: 'executor',
      finalizedSweepEvidence: await books.rail.matcher.revalidateMatchedBatch(batchId),
    });
  const realize = async (batchId: number, ledgerEntryId: number, coverageToBlock = 10_000_000) =>
    books.queries.createRevenueRealization({
      ledgerEntryId,
      accountingPeriodId: books.periodId,
      sweepBatchId: batchId,
      actor: 'finance',
      finalizedSweepEvidence: await books.rail.matcher.revalidateMatchedBatch(batchId),
      reconciliationBinding: { runKey: 'run', coverageToBlock, entryBlockNumber: 0 },
    });
  /** Two writes that wait for the same fee event, in the order that they are given. */
  const inOrder = async (
    feeEventId: number,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) => {
    const blocker = await books.database.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM treasury_order_v2_fee_events WHERE id = $1 FOR UPDATE', [
      feeEventId,
    ]);
    const waiting = async (count: number) => {
      for (let tries = 0; tries < 100; tries += 1) {
        const { rows } = await books.database.query(
          `SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].count >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('The write does not wait for the fee event');
    };
    const running = [first()];
    await waiting(1);
    running.push(second());
    await waiting(2);
    await blocker.query('COMMIT');
    blocker.release();
    return Promise.allSettled(running);
  };

  it('stops the whole batch when one of its orders is held, and keeps what outsiders report', async () => {
    const { chain, approvedBatch, sweep, read, match, propose, decide, queries, database } = books;
    const { fee, entries } = await newFee();
    const batch = await approvedBatch('order held', fee.id);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    const hold = () => propose(fee.id, 'ESCALATE', { finding: 'COMPROMISED_AUTHORITY' });
    const first = await hold();
    await expect(match(batch, swept)).rejects.toThrow(HELD);
    await decide(first.id, 'REJECTED');
    await match(batch, swept);
    for (const entry of entries) await pay(entry.id);

    const second = await hold();
    await expect(partner(batch.id)).rejects.toThrow(HELD);
    const delivered = await database.query(
      'SELECT transition, applied FROM partner_handoff_events WHERE sweep_batch_id = $1',
      [batch.id],
    );
    expect(delivered.rows).toEqual([{ transition: 'FROZEN', applied: false }]);
    await expect(handOff(batch.id)).rejects.toThrow(HELD);
    for (const entry of entries) {
      expect((await bank(entry.id)).confirmation.bank_state).toBe('CONFIRMED');
      await expect(pay(entry.id, ['EXTERNAL_EXECUTION_CONFIRMED'])).rejects.toThrow(HELD);
    }

    await decide(second.id, 'REJECTED');
    await partner(batch.id);
    await handOff(batch.id);
    for (const entry of entries) await pay(entry.id, ['EXTERNAL_EXECUTION_CONFIRMED']);
    const third = await hold();
    await expect(realize(batch.id, entries[0].id)).rejects.toThrow(HELD);
    await decide(third.id, 'REJECTED');
    for (const entry of entries) await realize(batch.id, entry.id);
    await hold();
    await expect(books.closeBatch(batch.id)).rejects.toThrow(HELD);
    expect(await queries.listHeldOrderV2Entries([entries[0].id])).toEqual(new Set([entries[0].id]));
  });

  it('holds every entry of a batch when its withdrawal is held', async () => {
    const { propose, queries } = books;
    const { fee, entries } = await newFee();
    const { batch, withdrawal } = await executed('withdrawal held', fee.id);
    await propose(withdrawal.id, 'ESCALATE', { finding: 'UNAUTHORIZED_WITHDRAWAL' });
    const [entry] = entries;
    expect(await queries.listHeldOrderV2Entries([entry.id])).toEqual(new Set([entry.id]));
    await expect(pay(entry.id)).rejects.toThrow(HELD);
    await expect(partner(batch.id)).rejects.toThrow(HELD);
    await expect(
      queries.upsertTreasuryPartnerHandoff({
        ledgerEntryId: entry.id,
        partnerCode: 'bridge',
        handoffReference: 'handoff',
        partnerStatus: 'SUBMITTED',
        actor: 'operator',
        initiatedAt: new Date(),
      } as never),
    ).rejects.toThrow(HELD);
  });

  it('sees a hold, or a lost block, that arrives while the withdrawal is being proven', async () => {
    const {
      chain,
      approvedBatch,
      sweep,
      read,
      match,
      propose,
      decide,
      eventOf,
      rail,
      queries,
      database,
    } = books;
    const { fee } = await newFee();
    const batch = await approvedBatch('late hold', fee.id);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    const withdrawal = await eventOf(swept.receipt.hash);
    const statusOf = async () => (await queries.getSweepBatchDetail(batch.id))?.batch.status;
    const verifier = (rail.matcher as unknown as { orderV2Verifier: { verify: unknown } })
      .orderV2Verifier as { verify: (...args: [string, number]) => Promise<unknown> };
    const real = verifier.verify.bind(verifier);
    const matchWhile = async (change: () => Promise<unknown>) => {
      const spy = jest.spyOn(verifier, 'verify').mockImplementation(async (...args) => {
        await change();
        return real(...args);
      });
      await match(batch, swept).finally(() => spy.mockRestore());
    };
    let hold = 0;
    await expect(
      matchWhile(async () => {
        const finding = { finding: 'UNAUTHORIZED_WITHDRAWAL' } as const;
        hold = (await propose(withdrawal.id, 'ESCALATE', finding)).id;
      }),
    ).rejects.toThrow(HELD);
    expect(await statusOf()).toBe('APPROVED');
    await decide(hold, 'REJECTED');

    const orphan = (value: string) =>
      database.query(
        `UPDATE treasury_order_v2_fee_events SET orphaned_at = ${value} WHERE id = $1`,
        [withdrawal.id],
      );
    await expect(matchWhile(() => orphan('NOW()'))).rejects.toThrow(/withdrawal left the chain/);
    expect(await statusOf()).toBe('APPROVED');
    await orphan('NULL');
    await match(batch, swept);
  });

  it('lets a hold or a reversal win over a payout and an approval that waited for it', async () => {
    const { propose, decide, proveEntries, queries, periodId, treasury, entriesOf } = books;
    const hold = (feeEventId: number) => () =>
      propose(feeEventId, 'ESCALATE', { finding: 'COMPROMISED_AUTHORITY' });
    const awaiting = (ledgerEntryId: number) => () =>
      pay(ledgerEntryId, ['AWAITING_EXTERNAL_CONFIRMATION']);

    const held = await newFee();
    await pay(held.entries[0].id, ['READY_FOR_EXTERNAL_HANDOFF']);
    const afterHold = await inOrder(held.fee.id, hold(held.fee.id), awaiting(held.entries[0].id));
    expect(afterHold.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);

    const reversed = await newFee();
    await pay(reversed.entries[0].id, ['READY_FOR_EXTERNAL_HANDOFF']);
    const { id: reversal } = await propose(reversed.fee.id, 'REVERSE');
    const afterReversal = await inOrder(
      reversed.fee.id,
      () => decide(reversal),
      awaiting(reversed.entries[0].id),
    );
    expect(afterReversal.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect((await queries.getLatestPayoutState(reversed.entries[0].id))?.state).toBe('CANCELLED');

    const approval = await newFee();
    await proveEntries();
    const { id: batchId } = await queries.createSweepBatch({
      batchKey: 'racing approval',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: '14000000',
      payoutReceiverAddress: treasury.address,
      createdBy: 'maker',
    });
    for (const { id: ledgerEntryId } of await entriesOf(approval.fee.id))
      await queries.addSweepBatchEntry({
        sweepBatchId: batchId,
        ledgerEntryId,
        allocatedBy: 'maker',
      });
    await queries.updateSweepBatchStatus({ batchId, status: 'PENDING_APPROVAL', actor: 'maker' });
    const afterApproval = await inOrder(approval.fee.id, hold(approval.fee.id), () =>
      queries.updateSweepBatchStatus({ batchId, status: 'APPROVED', actor: 'checker' }),
    );
    expect(afterApproval.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
  });

  it('finishes a batch whose fee and withdrawal moved, by its original entries', async () => {
    const { signedOf, eventOf, propose, decide, proveEntries, entriesOf, queries, database } =
      books;
    const { before, released, signedRelease, fee: first, entries } = await newFee();
    const { batch, swept } = await executed('moved', first.id);
    await partner(batch.id);
    await handOff(batch.id);
    await pay(entries[0].id);
    const signedSweep = await signedOf(swept.sent);
    await mineAgain(before, signedRelease, signedSweep);

    const states = async () =>
      Promise.all(entries.map(async ({ id }) => (await queries.getLatestPayoutState(id))?.state));
    expect(await states()).toEqual(['AWAITING_EXTERNAL_CONFIRMATION', 'PENDING_REVIEW']);
    await expect(pay(entries[1].id)).rejects.toThrow(/left the chain/);
    await bank(entries[0].id);
    await expect(pay(entries[0].id, ['EXTERNAL_EXECUTION_CONFIRMED'])).rejects.toThrow(
      /left the chain/,
    );

    const fee = await eventOf(released.hash);
    const { id: movedSweep } = await eventOf(swept.receipt.hash);
    const approvedAt = (value: Date) =>
      database.query('UPDATE sweep_batches SET approved_at = $2 WHERE id = $1', [batch.id, value]);
    await approvedAt(new Date('2090-01-01'));
    await expect(propose(movedSweep, 'REBIND_SWEEP')).rejects.toThrow(
      /older than the approval of the batch/,
    );
    await approvedAt(batch.approved_at!);
    await decide((await propose(movedSweep, 'REBIND_SWEEP')).id);
    await decide((await propose(fee.id, 'RESTORE')).id);
    await proveEntries();
    const restored = await entriesOf(fee.id);
    // The replacement must itself be proven before it says anything about the first entry.
    const prove = (state: string) =>
      database.query(
        `UPDATE treasury_ledger_entries SET canonicality_state = $2 WHERE order_v2_fee_event_id = $1`,
        [fee.id, state],
      );
    await prove('UNVERIFIED');
    await expect(pay(entries[0].id, ['EXTERNAL_EXECUTION_CONFIRMED'])).rejects.toThrow(
      /left the chain/,
    );
    await prove('CANONICAL');
    for (const entry of restored) await expect(pay(entry.id)).rejects.toThrow(/was used before/);

    await pay(entries[0].id, ['EXTERNAL_EXECUTION_CONFIRMED']);
    await pay(entries[1].id);
    await bank(entries[1].id);
    await pay(entries[1].id, ['EXTERNAL_EXECUTION_CONFIRMED']);
    await expect(realize(batch.id, entries[0].id, first.block_number)).rejects.toThrow(
      /requires reconciliation coverage/,
    );
    for (const entry of entries) await realize(batch.id, entry.id, fee.block_number);
    const detail = await queries.getSweepBatchDetail(batch.id);
    expect(detail!.entries.map(({ accounting_state }) => accounting_state)).toEqual([
      'REALIZED',
      'REALIZED',
    ]);
    expect((await books.closeBatch(batch.id)).status).toBe('CLOSED');
    expect(await books.closeIssues()).not.toContain('ORDER_V2_FEE_LEFT_CHAIN');
  });

  it('blocks the close when a fee that was paid out without a batch left the chain', async () => {
    const { closeIssues, queries, eventOf, propose, decide } = books;
    const known = await closeIssues();
    const { before, released, signedRelease, fee, entries } = await newFee();
    await books.proveEntries();
    for (const entry of entries) {
      await pay(entry.id);
      await bank(entry.id);
      await pay(entry.id, ['EXTERNAL_EXECUTION_CONFIRMED']);
    }
    await mineAgain(before);
    expect(await closeIssues()).toEqual([...known, 'ORDER_V2_FEE_LEFT_CHAIN'].sort());
    const listed = await queries.listOrderV2Exceptions({ limit: 200, offset: 0 });
    expect(listed.map(({ id }) => id)).toContain(fee.id);

    await mineAgain(await books.chain.provider.send('evm_snapshot', []), signedRelease);
    await decide((await propose((await eventOf(released.hash)).id, 'RESTORE')).id);
    expect(await closeIssues()).toEqual(known);
    const notCounted = await queries.listOrderV2EntriesNotCounted();
    expect(entries.map(({ id }) => notCounted.has(id))).toEqual([false, false]);
  });

  it('keeps a held order blocked and decidable after its block left the chain', async () => {
    const { closeIssues, propose, decide, queries } = books;
    const known = await closeIssues();
    const { before, fee } = await newFee();
    const finding = await propose(fee.id, 'ESCALATE', { finding: 'COMPROMISED_AUTHORITY' });
    await mineAgain(before);
    expect(await closeIssues()).toEqual([...known, 'ORDER_V2_HELD_FOR_CUSTODY'].sort());
    const listed = await queries.listOrderV2Exceptions({ limit: 200, offset: 0 });
    expect(listed.find(({ id }) => id === fee.id)?.resolutions.map(({ id }) => id)).toEqual([
      finding.id,
    ]);
    await decide(finding.id, 'REJECTED');
    expect(await closeIssues()).toEqual(known);
  });

  it('reverses only the entries that the proposal was about', async () => {
    const { propose, decide, entriesOf } = books;
    const { fee } = await newFee();
    const [first, stale] = [await propose(fee.id, 'REVERSE'), await propose(fee.id, 'REVERSE')];
    await decide(first.id);
    await decide((await propose(fee.id, 'RESTORE')).id);
    await expect(decide(stale.id)).rejects.toThrow(/no longer the entries/);
    expect((await entriesOf(fee.id)).filter(({ reversed }) => reversed === null)).toHaveLength(2);
  });

  it('leaves no entry in the books when its block leaves the chain during the approval', async () => {
    const { propose, decide, queries, database, eventOf, proveEntries } = books;
    const reversed = await newFee();
    await decide((await propose(reversed.fee.id, 'REVERSE')).id);
    // The same fee in a new block has no entry at all yet.
    const moved = await newFee();
    await mineAgain(moved.before, moved.signedRelease);
    await proveEntries();
    for (const fee of [reversed.fee, await eventOf(moved.released.hash)]) {
      const orphan = () =>
        queries.recordOrderV2FeeEventOrphaned({
          feeEventId: fee.id,
          cursorName: 'order_v2_fee_events',
          actor: 'test',
          verdict: {
            state: 'ORPHANED',
            reason: 'RECEIPT_MISSING',
            detail: 'test',
            expectedBlockHash: fee.block_hash,
            observedBlockHash: null,
            observedBlockNumber: null,
            observedLogIndex: null,
            depth: 1,
            stableBlockNumber: fee.block_number,
          } as never,
        });
      const { id: restore } = await propose(fee.id, 'RESTORE');
      const [approved, orphaned] = await inOrder(fee.id, () => decide(restore), orphan);
      expect(approved.status).toBe('fulfilled');
      if (orphaned.status === 'rejected') await orphan();
      const { rows } = await database.query(
        `SELECT canonicality_state FROM treasury_ledger_entries
         WHERE order_v2_fee_event_id = $1 AND reversed_by_resolution_id IS NULL`,
        [fee.id],
      );
      expect(rows.map(({ canonicality_state }) => canonicality_state)).toEqual([
        'ORPHANED',
        'ORPHANED',
      ]);
    }
  });

  it('uses a moved fee once for each component and once in total', async () => {
    const { propose, decide, eventOf, entriesOf, proveEntries, database } = books;
    const { before, released, signedRelease, entries } = await newFee();
    await proveEntries();
    const [, small] = [...entries].sort((a, b) => Number(b.amount_raw) - Number(a.amount_raw));
    await pay(small.id);
    await mineAgain(before, signedRelease);
    const moved = await eventOf(released.hash);
    await decide((await propose(moved.id, 'RESTORE')).id);
    await proveEntries();
    const restored = await entriesOf(moved.id);
    const again = restored.find(({ component_type }) => component_type === small.component_type)!;
    const other = restored.find(({ component_type }) => component_type !== small.component_type)!;
    await expect(pay(again.id)).rejects.toThrow(/was used before/);

    // A division of the same fee that leaves the used part out cannot pay the whole fee again.
    const whole = await database.query(
      `INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,
         amount_raw,source_timestamp,order_v2_fee_event_id,block_hash,log_index,log_address,log_identity_hash,
         canonicality_state,canonicality_verified_at)
       SELECT 'whole:'||entry_key,trade_id,tx_hash,block_number,event_name,'LOGISTICS','14000000',source_timestamp,
         order_v2_fee_event_id,block_hash,log_index,log_address,log_identity_hash,'CANONICAL',NOW()
       FROM treasury_ledger_entries WHERE id = $1 RETURNING id`,
      [other.id],
    );
    await expect(pay(whole.rows[0].id)).rejects.toThrow(/was used before/);
    await database.query('DELETE FROM treasury_ledger_entries WHERE id = $1', [whole.rows[0].id]);
    await pay(other.id);

    await expect(
      database.query(
        `INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,
           amount_raw,source_timestamp,order_v2_fee_event_id)
         SELECT 'twice:'||entry_key,trade_id,tx_hash,block_number,event_name,component_type,amount_raw,
           source_timestamp,order_v2_fee_event_id FROM treasury_ledger_entries WHERE id = $1`,
        [other.id],
      ),
    ).rejects.toThrow(/order_v2_booked_once/);
  });

  /** Starts a write while another one is not committed yet, and commits that one once the write waits for it. */
  const during = async (
    change: { first: string; last: string; values: unknown[] },
    write: () => Promise<unknown>,
  ) => {
    const other = await books.database.connect();
    try {
      await other.query('BEGIN');
      await other.query(change.first, change.values);
      const outcome = Promise.allSettled([write()]);
      let waits = false;
      for (let tries = 0; !waits && tries < 50; tries += 1) {
        const { rows } = await books.database.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        waits = rows.length > 0;
        if (!waits) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await other.query(change.last, change.values);
      await other.query('COMMIT');
      return (await outcome)[0];
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  };

  it('waits for a block that is being taken back, without a deadlock', async () => {
    const { fee, entries } = await newFee();
    await books.proveEntries();
    const outcome = await during(
      {
        first: `WITH locked AS (SELECT id FROM treasury_ledger_entries WHERE order_v2_fee_event_id = $1 FOR UPDATE)
                UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE id IN (SELECT id FROM locked)`,
        last: 'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        values: [fee.id],
      },
      () => pay(entries[0].id, ['READY_FOR_EXTERNAL_HANDOFF']),
    );
    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: { constraint: 'treasury_order_v2_left_chain' },
    });
    // The chain of this test never lost the block.
    await books.database.query(
      'UPDATE treasury_order_v2_fee_events SET orphaned_at = NULL WHERE id = $1',
      [fee.id],
    );
  });

  it('waits for a hold on the withdrawal of the batch', async () => {
    const { fee, entries } = await newFee();
    const { withdrawal } = await executed('withdrawal hold race', fee.id);
    const outcome = await during(
      {
        first: 'SELECT id FROM treasury_order_v2_fee_events WHERE id = $1 FOR UPDATE',
        last: `INSERT INTO treasury_order_v2_resolutions
                 (order_v2_fee_event_id, action, finding, reason, evidence_reference, proposed_by)
               VALUES ($1, 'ESCALATE', 'UNAUTHORIZED_WITHDRAWAL', 'test', 'test', 'maker')`,
        values: [withdrawal.id],
      },
      () => pay(entries[0].id, ['READY_FOR_EXTERNAL_HANDOFF']),
    );
    expect(outcome).toMatchObject({
      status: 'rejected',
      reason: { constraint: 'treasury_order_v2_held' },
    });
  });

  it('takes a chain that does not answer for an outage, never for a refusal', async () => {
    const { chain, propose, eventOf, signedOf } = books;
    const { fee } = await newFee();
    const before = await chain.provider.send('evm_snapshot', []);
    const { swept } = await executed('outage', fee.id);
    await mineAgain(before, await signedOf(swept.sent));
    const withdrawal = await eventOf(swept.receipt.hash);
    const spy = jest
      .spyOn(chain.provider, 'getTransactionReceipt')
      .mockRejectedValue(new Error('connect ECONNREFUSED'));
    const error = await propose(withdrawal.id, 'REBIND_SWEEP').catch((cause: unknown) => cause);
    spy.mockRestore();
    expect(error).toBeInstanceOf(Error);
    expect(isCallerSafeError(error)).toBe(false);
  });
});
