/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * The steps of an order escrow V2 fee after its withdrawal, as the service takes them.
 */
import type { OrderV2Books } from './orderV2Books';

/** The books start after the steps are declared. */
export function orderV2Steps(books: () => OrderV2Books) {
  const partner = (sweepBatchId: number, handoffStatus: 'SUBMITTED' | 'COMPLETED' = 'COMPLETED') =>
    books().queries.upsertPartnerHandoff({
      sweepBatchId,
      partnerName: 'bridge',
      partnerReference: `reference-${sweepBatchId}`,
      handoffStatus,
      evidenceReference: `receipt-${sweepBatchId}`,
    });
  const bank = (ledgerEntryId: number) =>
    books().queries.upsertBankPayoutConfirmation({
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
    books().queries.updateSweepBatchStatus({
      batchId,
      status: 'HANDED_OFF',
      actor: 'executor',
      finalizedSweepEvidence: await books().rail.matcher.revalidateMatchedBatch(batchId),
    });
  const realize = async (batchId: number, ledgerEntryId: number, coverageToBlock = 10_000_000) =>
    books().queries.createRevenueRealization({
      ledgerEntryId,
      accountingPeriodId: books().periodId,
      sweepBatchId: batchId,
      actor: 'finance',
      finalizedSweepEvidence: await books().rail.matcher.revalidateMatchedBatch(batchId),
      reconciliationBinding: { runKey: 'run', coverageToBlock, entryBlockNumber: 0 },
    });
  /** Two writes that wait for the same fee event, in the order that they are given. */
  const inOrder = async (
    feeEventId: number,
    first: () => Promise<unknown>,
    second: () => Promise<unknown>,
  ) => {
    const blocker = await books().database.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM treasury_order_v2_fee_events WHERE id = $1 FOR UPDATE', [
      feeEventId,
    ]);
    const waiting = async (count: number) => {
      for (let tries = 0; tries < 100; tries += 1) {
        const { rows } = await books().database.query(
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
  return { partner, bank, handOff, realize, inOrder };
}
