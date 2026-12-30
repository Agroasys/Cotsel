/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Closing a period with money of both settlement versions, with the real schema.
 */
import { at, ESCROW, HIDDEN, ORDER, usePeriodBooks, word } from './helpers/periodBooks';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;

describePostgres('closing a period of two settlement versions', () => {
  jest.setTimeout(120_000);
  const books = usePeriodBooks('treasury_scopes');
  const { feeEvent, entry, bookOrder, gate, codes } = books;

  it('is ready when both versions agree, and shows how the fees of version 2 add up', async () => {
    await bookOrder(ORDER, '1004', 500);
    await entry('7', '50', 400);
    const packet = await books.loadPacket(books.periodId, gate());
    expect(packet).toMatchObject({
      scopes: ['V1', 'V2'],
      ready_for_close: true,
      order_v2_liability: { opening_raw: '0', accruals_raw: '1004', closing_raw: '1004' },
    });
    expect(await books.loadPacket(books.periodId, gate(), 'V1')).toMatchObject({
      scopes: ['V1'],
      order_v2_liability: null,
      rollforward: { new_accruals_raw: '50' },
    });
  });

  it('names an unreconciled fee that is in no batch, and closes version 1 without it', async () => {
    await bookOrder(ORDER, '1004', 500);
    const packet = await books.loadPacket(books.periodId, gate({ reconciled: [] }));
    expect(packet.ready_for_close).toBe(false);
    expect(packet.blocking_issues).toContainEqual(
      expect.objectContaining({ code: 'RECONCILIATION_BLOCKED', trade_id: ORDER }),
    );
    expect(await codes(gate({ reconciled: [] }), 'V1')).toEqual([]);
  });

  it('refuses a fee that the escrow holds and Treasury never recorded', async () => {
    await bookOrder(ORDER, '904', 500);
    expect(await codes()).toEqual(['ORDER_V2_FEES_DIFFER']);
  });

  it('is not held by an order of the next period', async () => {
    await bookOrder(ORDER, '1004', 500);
    await bookOrder(HIDDEN, '6', 1500);
    expect(await codes(gate({ accrued: '1010' }))).toEqual([]);
  });

  it.each([
    ['no usable run', { blockedReasons: ['stale'] }, 'ORDER_V2_REVIEW_UNAVAILABLE'],
    ['a run from before the end', { checkpoint: 900 }, 'ORDER_V2_REVIEW_BEFORE_PERIOD_END'],
  ])('refuses %s, also in a period without orders', async (_, review, code) => {
    expect(await codes(gate(review))).toEqual([code]);
    expect(await codes(gate(review), 'V1')).toEqual([]);
  });

  it('refuses a full close when the settings of version 2 are gone but its money was recorded', async () => {
    await bookOrder(ORDER, '1004', 500);
    books.config.orderEscrowV2 = null;
    expect(await codes()).toEqual(['ORDER_V2_PERIOD_UNREAD']);
    expect(await codes(gate(), 'V1')).toEqual([]);
  });

  it('is held for version 2 by its own money only, not by a batch of version 1', async () => {
    await bookOrder(ORDER, '1004', 500);
    const entryId = await entry('7', '50', 400);
    const batch = await books.database.query(
      `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by)
       VALUES ('open', $1, 'USDC', '50', 'DRAFT', 'user:creator') RETURNING id`,
      [books.periodId],
    );
    // Without entries nobody can say which version the batch belongs to.
    expect(await codes(gate(), 'V2')).toEqual(['BATCH_NOT_CLOSED']);
    await books.database.query(
      `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
       VALUES ($1, $2, 'ALLOCATED', '50', 'user:creator')`,
      [batch.rows[0].id, entryId],
    );
    expect(await codes(gate(), 'V2')).toEqual([]);
    expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
  });

  it('refuses a batch that would pay out both versions', async () => {
    const [first, second] = [await entry('7', '50', 400), await bookOrder(ORDER, '1004', 500)];
    await books.database.query(
      "UPDATE treasury_ledger_entries SET canonicality_state = 'CANONICAL', canonicality_verified_at = NOW(), block_hash = $1, log_index = 0, log_address = $2, log_identity_hash = $3",
      [word('f'), ESCROW, 'd'.repeat(64)],
    );
    const batch = await books.queries.createSweepBatch({
      batchKey: 'mixed',
      accountingPeriodId: books.periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: '1054',
      createdBy: 'user:creator',
    } as never);
    const allocate = (ledgerEntryId: number) =>
      books.queries.addSweepBatchEntry({
        sweepBatchId: batch.id,
        ledgerEntryId,
        allocatedBy: 'user:maker',
      });
    await allocate(first);
    await expect(allocate(second)).rejects.toThrow('two escrow versions');
    expect(await books.queries.listSweepBatchEntries(batch.id)).toHaveLength(1);
  });

  it('refuses a batch of both versions also from a release that does not check it', async () => {
    const [first, second] = [await bookOrder(ORDER, '1004', 500), await entry('7', '50', 400)];
    const batch = await books.database.query(
      `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by,
         order_v2_reference)
       VALUES ('old release', $1, 'USDC', '1054', 'DRAFT', 'user:creator', $2) RETURNING id`,
      [books.periodId, word('9')],
    );
    const allocate = (entryId: number, amount: string) =>
      books.database.query(
        `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
         VALUES ($1, $2, 'ALLOCATED', $3, 'user:creator')`,
        [batch.rows[0].id, entryId, amount],
      );
    await allocate(first, '1004');
    await expect(allocate(second, '50')).rejects.toThrow('two escrow versions');
  });

  it('takes a fee of version 2 off the chain only as a whole', async () => {
    const feeEventId = await feeEvent(ORDER, '1004', 500);
    const entryId = await entry(ORDER, '1004', 500, feeEventId);
    const loseEntry =
      "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE id = $1";
    await expect(books.database.query(loseEntry, [entryId])).rejects.toThrow('as a whole');
    expect((await books.queries.getLedgerEntryById(entryId))?.canonicality_state).toBe(
      'UNVERIFIED',
    );

    const v1 = await entry('7', '50', 400);
    await books.database.query(loseEntry, [v1]);
    const client = await books.database.connect();
    try {
      await client.query('BEGIN');
      await client.query(loseEntry, [entryId]);
      await client.query(
        'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        [feeEventId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await books.queries.getLedgerEntryById(entryId))?.canonicality_state).toBe('ORPHANED');
  });

  it('reverses a fee in the period that found the reorganization, and leaves the earlier one alone', async () => {
    await feeEvent(ORDER, '1004', 500, at(1500));
    await feeEvent(HIDDEN, '6', 700);
    await feeEvent(null, '4', 1200);
    expect(await books.queries.readOrderV2Liability(at(0), at(1000))).toEqual({
      opening_raw: '0',
      accruals_raw: '1010',
      reversals_raw: '0',
      withdrawals_raw: '0',
      closing_raw: '1010',
    });
    expect(await books.queries.readOrderV2Liability(at(1001), at(2000))).toEqual({
      opening_raw: '1010',
      accruals_raw: '0',
      reversals_raw: '1004',
      withdrawals_raw: '4',
      closing_raw: '2',
    });
    expect(
      await books.queries.sumOrderV2OutstandingFees(
        { chainId: 31337, escrowAddress: ESCROW },
        2000,
      ),
    ).toBe(2n);
  });

  it('counts a fee that came back in another block when it was recorded again', async () => {
    await feeEvent(ORDER, '1004', 500, at(1500));
    // The new block has a time inside the closed period.
    const again = await feeEvent(ORDER, '1004', 501);
    await books.database.query(
      'UPDATE treasury_order_v2_fee_events SET created_at = $2 WHERE id = $1',
      [again, at(1600)],
    );
    expect(await books.queries.readOrderV2Liability(at(0), at(1000))).toMatchObject({
      accruals_raw: '1004',
      closing_raw: '1004',
    });
    expect(await books.queries.readOrderV2Liability(at(1001), at(2000))).toEqual({
      opening_raw: '1004',
      accruals_raw: '1004',
      reversals_raw: '1004',
      withdrawals_raw: '0',
      closing_raw: '1004',
    });
  });

  it('counts a fee at the moment between two periods once', async () => {
    await feeEvent(ORDER, '1004', 1000);
    expect(await books.queries.readOrderV2Liability(at(0), at(1000))).toMatchObject({
      accruals_raw: '1004',
      closing_raw: '1004',
    });
    expect(await books.queries.readOrderV2Liability(at(1000), at(2000))).toMatchObject({
      opening_raw: '1004',
      accruals_raw: '0',
      closing_raw: '1004',
    });
  });

  it('says when unswept fees of version 1 were never assessed', async () => {
    await entry('7', '50', 400);
    expect((await books.loadPacket(books.periodId, gate(), 'V1')).warning_issues).toContainEqual(
      expect.objectContaining({
        code: 'VERSION_1_FEES_NOT_ASSESSED',
        details: { entryCount: 1, amountRaw: '50' },
      }),
    );
  });

  it('keeps the evidence of a full close, whatever is recorded later', async () => {
    await bookOrder(ORDER, '1004', 500);
    const closePacket = await books.loadPacket(books.periodId, gate());
    expect(await books.queries.getStoredClosePacket(books.periodId, 'ALL')).toBeNull();
    await books.queries.updateAccountingPeriodStatus({
      periodId: books.periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    const close = (packet: typeof closePacket) =>
      books.queries.updateAccountingPeriodStatus({
        periodId: books.periodId,
        status: 'CLOSED',
        actor: 'user:approver',
        closePacket: packet,
      });
    // Without its evidence the period does not close either.
    const { ready_for_close: _, ...incomplete } = closePacket;
    await expect(close(incomplete as never)).rejects.toThrow('check constraint');
    expect((await books.queries.getAccountingPeriodById(books.periodId))?.status).toBe(
      'PENDING_CLOSE',
    );
    await close(closePacket);
    await bookOrder(HIDDEN, '6', 600);
    expect(
      (await books.queries.getStoredClosePacket(books.periodId, 'ALL'))?.order_v2_liability,
    ).toMatchObject({ closing_raw: '1004' });
  });

  it('keeps the close of one version with its evidence, once, by somebody who did not prepare it', async () => {
    const packet = await books.loadPacket(books.periodId, gate(), 'V1');
    const close = (actor: string, changes = {}) =>
      books.queries.closeAccountingPeriodScope({
        periodId: books.periodId,
        scope: 'V1',
        actor,
        closeReason: null,
        packet: { ...packet, ...changes },
      });
    await expect(close('user:approver')).rejects.toThrow('Invalid accounting period transition');
    await books.queries.updateAccountingPeriodStatus({
      periodId: books.periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    await expect(close('user:maker')).rejects.toThrow('different actor');
    await expect(close('user:creator')).rejects.toThrow('different actor');
    await expect(close('user:approver', { ready_for_close: false })).rejects.toThrow(
      'check constraint',
    );
    expect(await close('user:approver')).toMatchObject({ scope: 'V1', closed_by: 'user:approver' });
    await expect(close('user:approver')).rejects.toThrow('already closed for V1');
    expect((await books.queries.getAccountingPeriodById(books.periodId))?.status).toBe(
      'PENDING_CLOSE',
    );
  });

  describe('an earlier release that does not know version 2', () => {
    /** Exactly what it runs: no packet, and every ledger entry in one export. */
    const close = () =>
      books.queries.updateAccountingPeriodStatus({
        periodId: books.periodId,
        status: 'CLOSED',
        actor: 'user:approver',
      });
    const capture = async () => {
      const job = await books.database.query(
        `INSERT INTO treasury_export_jobs (id, caller_id, idempotency_key_hash, request_hash, cutoff, status, attempt,
           access_expires_at)
         VALUES (gen_random_uuid(), 'test', $1, $1, NOW(), 'BUILDING', 1, NOW() + INTERVAL '1 hour') RETURNING id`,
        [String(books.nextNumber()).padStart(64, '0')],
      );
      return books.database.query(
        `INSERT INTO treasury_export_rows (job_id, attempt, position, ledger_entry_id, captured_row, source_evidence)
         SELECT $1, 1, row_number() OVER (ORDER BY e.id) - 1, e.id, to_jsonb(e), '{}'::jsonb
         FROM treasury_ledger_entries e`,
        [job.rows[0].id],
      );
    };
    beforeEach(() =>
      books.queries.updateAccountingPeriodStatus({
        periodId: books.periodId,
        status: 'PENDING_CLOSE',
        actor: 'user:maker',
      }),
    );

    it('closes and exports as before while version 2 has no money', async () => {
      await entry('7', '100', 10);
      expect((await capture()).rowCount).toBe(1);
      expect((await close()).status).toBe('CLOSED');
    });

    it('cannot close a period without the evidence, or export the fees of version 2', async () => {
      await entry('7', '100', 10);
      await bookOrder(ORDER, '1004', 20);
      await expect(close()).rejects.toThrow('treasury_period_close_needs_its_evidence');
      expect((await books.queries.getAccountingPeriodById(books.periodId))?.status).toBe(
        'PENDING_CLOSE',
      );
      await expect(capture()).rejects.toThrow('treasury_export_rows_are_of_one_version');
    });
  });
});
