/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A finding of custody and security, and what it does to the close of each settlement version.
 */
import type { SettlementScope } from '../src/core/settlementScope';
import { ORDER, usePeriodBooks } from './helpers/periodBooks';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;

describePostgres('a finding of custody and security', () => {
  jest.setTimeout(120_000);
  const books = usePeriodBooks('treasury_findings');
  const { feeEvent, entry, gate, codes, waitForLock } = books;

  const SHARED = 'SHARED_AUTHORITY_UNDER_INVESTIGATION';
  const find = async (finding: string, feeEventId: number) =>
    (
      await books.database.query(
        `INSERT INTO treasury_order_v2_resolutions (order_v2_fee_event_id, action, finding, reason,
             evidence_reference, proposed_by)
           VALUES ($1, 'ESCALATE', $2, 'test', 'case', 'user:maker') RETURNING id`,
        [feeEventId, finding],
      )
    ).rows[0].id as number;
  const decide = (resolutionId: number, decision: string) =>
    books.database.query(
      `INSERT INTO treasury_order_v2_resolution_decisions (resolution_id, decision, decided_by)
         VALUES ($1, $2, 'user:checker')`,
      [resolutionId, decision],
    );
  /** One fee of each version, and an open batch with the fee of version 1. */
  const bookBoth = async () => {
    const feeEventId = await feeEvent(ORDER, '1004', 500);
    await entry(ORDER, '1004', 500, feeEventId);
    const v1 = await entry('7', '50', 400);
    const batch = await books.database.query(
      `INSERT INTO sweep_batches (batch_key, accounting_period_id, asset_symbol, expected_total_raw, status, created_by)
         VALUES ('v1', $1, 'USDC', '50', 'DRAFT', 'user:creator') RETURNING id`,
      [books.periodId],
    );
    await books.database.query(
      `INSERT INTO sweep_batch_entries (sweep_batch_id, ledger_entry_id, allocation_status, entry_amount_raw, allocated_by)
         VALUES ($1, $2, 'ALLOCATED', '50', 'user:creator')`,
      [batch.rows[0].id, v1],
    );
    const pay = () =>
      books.database.query(
        "INSERT INTO payout_lifecycle_events (ledger_entry_id, state) VALUES ($1, 'EXTERNAL_EXECUTION_CONFIRMED')",
        [v1],
      );
    const submit = () =>
      books.database.query("UPDATE sweep_batches SET status = 'PENDING_APPROVAL' WHERE id = $1", [
        batch.rows[0].id,
      ]);
    return { feeEventId, v1, pay, submit };
  };

  it('about the shared authority stops the money and the close of both versions', async () => {
    const { feeEventId, v1, pay, submit } = await bookBoth();
    const finding = await find('COMPROMISED_AUTHORITY', feeEventId);
    const stopped = async () => {
      expect(await codes(gate(), 'V1')).toContain(SHARED);
      expect(await codes(gate(), 'V2')).toContain(SHARED);
      expect(await codes()).toContain(SHARED);
      expect(await books.queries.listHeldOrderV2Entries([v1])).toEqual(new Set([v1]));
      await expect(submit()).rejects.toThrow('held for custody and security');
      await expect(pay()).rejects.toThrow('held for custody and security');
    };
    await stopped();
    await decide(finding, 'APPROVED');
    await stopped();

    const { rows } = await books.database.query(
      'SELECT count(*)::int AS steps FROM payout_lifecycle_events',
    );
    expect(rows[0].steps).toBe(0);
  });

  it('lets both versions go on after another person rejected it', async () => {
    const { feeEventId, v1, pay, submit } = await bookBoth();
    await decide(await find('COMPROMISED_AUTHORITY', feeEventId), 'REJECTED');
    expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
    expect(await codes(gate(), 'V2')).toEqual([]);
    expect(await books.queries.listHeldOrderV2Entries([v1])).toEqual(new Set());
    await submit();
    await pay();
  });

  it.each(['UNCERTAIN_SIGNING', 'UNAUTHORIZED_WITHDRAWAL'])(
    'about one order of version 2 (%s) leaves version 1 alone',
    async (finding) => {
      const { feeEventId, pay, submit } = await bookBoth();
      await find(finding, feeEventId);
      expect(await codes(gate(), 'V1')).toEqual(['BATCH_NOT_CLOSED']);
      expect(await codes(gate(), 'V2')).toEqual(['ORDER_V2_HELD_FOR_CUSTODY']);
      await submit();
      await pay();
    },
  );

  it('stops a close whose evidence was read before it', async () => {
    const feeEventId = await feeEvent(ORDER, '1004', 500);
    await entry(ORDER, '1004', 500, feeEventId);
    await entry('7', '50', 400);
    await books.queries.updateAccountingPeriodStatus({
      periodId: books.periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    const packets = {
      V1: await books.loadPacket(books.periodId, gate(), 'V1'),
      V2: await books.loadPacket(books.periodId, gate(), 'V2'),
      ALL: await books.loadPacket(books.periodId, gate()),
    };
    expect(Object.values(packets).map(({ ready_for_close }) => ready_for_close)).toEqual([
      true,
      true,
      true,
    ]);
    const closeScope = (scope: SettlementScope) =>
      books.queries.closeAccountingPeriodScope({
        periodId: books.periodId,
        scope,
        actor: 'user:approver',
        closeReason: null,
        packet: packets[scope],
      });
    const closeAll = () =>
      books.queries.updateAccountingPeriodStatus({
        periodId: books.periodId,
        status: 'CLOSED',
        actor: 'user:approver',
        closePacket: packets.ALL,
      });
    const NEW = 'Read the close packet of the period again';

    const shared = await find('COMPROMISED_AUTHORITY', feeEventId);
    await expect(closeScope('V1')).rejects.toThrow(NEW);
    await expect(closeScope('V2')).rejects.toThrow(NEW);
    await expect(closeAll()).rejects.toThrow(NEW);
    await decide(shared, 'REJECTED');

    const narrow = await find('UNCERTAIN_SIGNING', feeEventId);
    await expect(closeScope('V2')).rejects.toThrow(NEW);
    await expect(closeAll()).rejects.toThrow(NEW);
    expect(await closeScope('V1')).toMatchObject({ scope: 'V1' });
    await decide(narrow, 'REJECTED');

    await feeEvent(null, '4', 600);
    await expect(closeScope('V2')).rejects.toThrow(NEW);
    await expect(closeAll()).rejects.toThrow(NEW);
    expect((await books.queries.getAccountingPeriodById(books.periodId))?.status).toBe(
      'PENDING_CLOSE',
    );
  });

  it('waits for a finding that is being written, and then stops the close', async () => {
    const feeEventId = await feeEvent(ORDER, '1004', 500);
    await entry(ORDER, '1004', 500, feeEventId);
    await books.queries.updateAccountingPeriodStatus({
      periodId: books.periodId,
      status: 'PENDING_CLOSE',
      actor: 'user:maker',
    });
    const packet = await books.loadPacket(books.periodId, gate(), 'V1');
    const writer = await books.database.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(
        `INSERT INTO treasury_order_v2_resolutions (order_v2_fee_event_id, action, finding, reason,
             evidence_reference, proposed_by)
           VALUES ($1, 'ESCALATE', 'COMPROMISED_AUTHORITY', 'test', 'case', 'user:maker')`,
        [feeEventId],
      );
      const closing = books.queries
        .closeAccountingPeriodScope({
          periodId: books.periodId,
          scope: 'V1',
          actor: 'user:approver',
          closeReason: null,
          packet,
        })
        .then(
          () => 'closed',
          (error: Error) => error.message,
        );
      await waitForLock();
      await writer.query('COMMIT');
      expect(await closing).toContain('Something new stops this close');
    } finally {
      writer.release();
    }
  });
});
