/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A close stands on the evidence that somebody read. Whatever changes the money after that stops it.
 */
import type { SettlementScope } from '../src/core/settlementScope';
import type { OrderV2Review } from '../src/core/orderV2ReconciliationGate';
import { HIDDEN, ORDER, usePeriodBooks } from './helpers/periodBooks';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const describePostgres = runPostgresIntegrationTests ? describe : describe.skip;

describePostgres('what changed after the evidence of a close was read', () => {
  jest.setTimeout(120_000);
  const books = usePeriodBooks('treasury_evidence');
  const { feeEvent, entry, gate, waitForLock } = books;

  const NEW = 'Read the close packet of the period again';
  let feeEventId: number;
  let close: (scope: SettlementScope | 'ALL') => Promise<unknown>;

  beforeEach(async () => {
    feeEventId = await feeEvent(ORDER, '1004', 500);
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
    expect(Object.values(packets).every((packet) => packet.ready_for_close)).toBe(true);
    close = (scope) =>
      scope === 'ALL'
        ? books.queries.updateAccountingPeriodStatus({
            periodId: books.periodId,
            status: 'CLOSED',
            actor: 'user:approver',
            closePacket: packets.ALL,
          })
        : books.queries.closeAccountingPeriodScope({
            periodId: books.periodId,
            scope,
            actor: 'user:approver',
            closeReason: null,
            packet: packets[scope],
          });
  });

  const setCursor = (nextBlock: number) =>
    books.database.query(
      "UPDATE treasury_ingestion_state SET next_block_number = $1 WHERE cursor_name = 'order_v2_fee_events'",
      [nextBlock],
    );
  const loseFee = async () => {
    const client = await books.database.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE order_v2_fee_event_id = $1",
        [feeEventId],
      );
      await client.query(
        'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        [feeEventId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };
  const expectOnlyVersion1Closes = async () => {
    await expect(close('V2')).rejects.toThrow(NEW);
    await expect(close('ALL')).rejects.toThrow(NEW);
    expect(await close('V1')).toMatchObject({ scope: 'V1' });
  };

  it('stops version 2 when blocks must be read again, whether or not they were by now', async () => {
    await loseFee();
    await setCursor(500);
    await expect(close('V2')).rejects.toThrow(NEW);
    await expect(close('ALL')).rejects.toThrow(NEW);
    await setCursor(2100);
    await expectOnlyVersion1Closes();
  });

  it('waits for a fee that is leaving the chain, and then stops version 2', async () => {
    const writer = await books.database.connect();
    try {
      // The steps of an orphaning, with the cursor last.
      await writer.query('BEGIN');
      await writer.query(
        'UPDATE treasury_order_v2_fee_events SET orphaned_at = NOW() WHERE id = $1',
        [feeEventId],
      );
      await writer.query(
        "UPDATE treasury_ledger_entries SET canonicality_state = 'ORPHANED' WHERE order_v2_fee_event_id = $1",
        [feeEventId],
      );
      await writer.query('LOCK TABLE treasury_ingestion_state IN EXCLUSIVE MODE');
      const closing = close('V2').then(
        () => 'closed',
        (error: Error) => error.message,
      );
      await waitForLock();
      await writer.query('COMMIT');
      expect(await closing).toContain(NEW);
    } finally {
      writer.release();
    }
  });

  it('stops version 2 while the blocks of the period are being read again', async () => {
    await setCursor(500);
    await expectOnlyVersion1Closes();
  });

  it('stops version 2 when a fee was recorded while the evidence was being read', async () => {
    const reviewing = {
      ...(gate() as { readOrderV2Review: () => Promise<OrderV2Review> }),
      readOrderV2Review: async () => {
        await entry(HIDDEN, '4', 600, await feeEvent(HIDDEN, '4', 600));
        return (gate() as { readOrderV2Review: () => Promise<OrderV2Review> }).readOrderV2Review();
      },
    } as never;
    const packet = await books.loadPacket(books.periodId, reviewing, 'V2');
    await expect(
      books.queries.closeAccountingPeriodScope({
        periodId: books.periodId,
        scope: 'V2',
        actor: 'user:approver',
        closeReason: null,
        packet,
      }),
    ).rejects.toThrow(NEW);
  });

  it('stops the whole period when its evidence was read before version 2 had money', async () => {
    const { order_v2_marks: _read, ...withoutVersion2 } = await books.loadPacket(
      books.periodId,
      gate(),
    );
    await expect(
      books.queries.updateAccountingPeriodStatus({
        periodId: books.periodId,
        status: 'CLOSED',
        actor: 'user:approver',
        closePacket: { ...withoutVersion2, order_v2_marks: null },
      }),
    ).rejects.toThrow(NEW);
  });

  it('stops version 2 when the period has a fee that the evidence does not have', async () => {
    await entry(HIDDEN, '4', 600, await feeEvent(HIDDEN, '4', 600));
    await expectOnlyVersion1Closes();
  });

  it('stops version 2 when a fee was reversed and booked again', async () => {
    await books.database.query(
      `INSERT INTO payout_lifecycle_events (ledger_entry_id, state)
         SELECT id, 'PENDING_REVIEW' FROM treasury_ledger_entries WHERE order_v2_fee_event_id = $1`,
      [feeEventId],
    );
    for (const action of ['REVERSE', 'RESTORE'] as const) {
      const { id } = await books.queries.insertOrderV2Resolution({
        feeEventId,
        action,
        finding: null,
        components:
          action === 'RESTORE'
            ? [{ componentType: 'PLATFORM_FEE', amountRaw: '1004', metadata: {} }]
            : null,
        sweepEvidence: null,
        reason: 'test',
        evidenceReference: 'case',
        actor: 'user:maker',
      } as never);
      await books.queries.decideOrderV2Resolution({
        resolutionId: id,
        decision: 'APPROVED',
        actor: 'user:checker',
        note: null,
      });
    }
    await expectOnlyVersion1Closes();
  });

  it.each(['V2', 'ALL'] as const)(
    'lets %s close when only the next period went on',
    async (scope) => {
      await entry(HIDDEN, '4', 1200, await feeEvent(HIDDEN, '4', 1200));
      await setCursor(2100);
      expect(await close(scope)).toBeTruthy();
    },
  );
});
