/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * A batch of order escrow V2 fees is taken back only when its money certainly did not move.
 */
import { isCallerSafeError } from '@agroasys/shared-http';
import { startOrderV2Books, type OrderV2Books } from './helpers/orderV2Books';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;

suite('voiding a batch of order escrow V2 fees (postgres)', () => {
  jest.setTimeout(180_000);
  let books: OrderV2Books;
  beforeAll(async () => {
    books = await startOrderV2Books('treasury_order_v2_void');
  });
  afterAll(() => books?.stop());

  /** Approved, and given to the Gateway for signing at the current time of the chain. */
  const authorizedBatch = async (key: string, feeEventId: number) => {
    const { authorizeSweepExecution } =
      await import('../src/database/queries/sweepBatchTransitions');
    const batch = await books.approvedBatch(key, feeEventId);
    await authorizeSweepExecution(batch.id, 'executor');
    await books.database.query(
      'UPDATE sweep_batches SET exact_execution_authorized_at = to_timestamp($2) WHERE id = $1',
      [batch.id, await books.chain.now()],
    );
    return batch;
  };
  const voidBatch = async (batchId: number, actor = 'checker') => {
    const { voidOrderV2Batch } = await import('../src/core/sweepBatchVoid');
    return voidOrderV2Batch({ batchId, actor, reason: 'test', evidenceReference: 'case-1' });
  };

  it('voids an approved batch only when its withdrawal can no longer arrive', async () => {
    const { chain, queries, read, propose, decide, approvedBatch, sweep, match } = books;
    const { fee, entries } = await books.newFee();
    const batch = await authorizedBatch('void-late', fee.id);

    await chain.advance(590);
    await read();
    await expect(voidBatch(batch.id)).rejects.toThrow(/has not read the order escrow V2 past/);
    await chain.advance(60);
    await read();
    await expect(voidBatch(batch.id, 'maker')).rejects.toThrow(/different actor/);
    const { id: hold } = await propose(fee.id, 'ESCALATE', { finding: 'UNCERTAIN_SIGNING' });
    await expect(voidBatch(batch.id)).rejects.toThrow(/held for custody and security/);
    await decide(hold, 'REJECTED');
    // Prepared again after the chain was read.
    await expect(
      queries.voidOrderV2SweepBatch({
        batchId: batch.id,
        authorizedAt: new Date(0),
        actor: 'checker',
        reason: 'test',
        evidenceReference: 'case-1',
      }),
    ).rejects.toThrow(/prepared again/);

    expect(await voidBatch(batch.id)).toMatchObject({
      status: 'VOID',
      metadata: { voided: { actor: 'checker', reason: 'test', evidenceReference: 'case-1' } },
    });
    expect(await queries.listSweepBatchEntries(batch.id)).toEqual(
      entries.map(({ id }) =>
        expect.objectContaining({
          ledger_entry_id: id,
          allocation_status: 'RELEASED',
          released_by: 'checker',
        }),
      ),
    );
    await expect(voidBatch(batch.id)).rejects.toThrow(/Invalid sweep batch transition/);

    // The same fee can go into another batch now, and is paid once.
    const second = await approvedBatch('void-late-second', fee.id);
    await chain.advance(120);
    const swept = await sweep(second);
    await read();
    await match(second, swept);
    await books.expectBalanced();
  });

  it('takes a chain that does not answer for an outage, and leaves the batch as it was', async () => {
    const { chain, queries, read } = books;
    const { config } = await import('../src/config');
    const { fee } = await books.newFee();
    const batch = await authorizedBatch('void-outage', fee.id);
    await chain.advance(700);
    await read();
    const { rpcUrl } = config;
    config.rpcUrl = 'http://127.0.0.1:1';
    const error = await voidBatch(batch.id).catch((cause: unknown) => cause);
    config.rpcUrl = rpcUrl;
    expect(error).toBeInstanceOf(Error);
    expect(isCallerSafeError(error)).toBe(false);
    expect((await queries.getSweepBatchDetail(batch.id))?.batch.status).toBe('APPROVED');
    expect(await voidBatch(batch.id)).toMatchObject({ status: 'VOID' });
  });

  it('never voids a batch that the escrow paid out, also after the block left the chain', async () => {
    const { chain, sweep, read } = books;
    const { fee } = await books.newFee();
    const batch = await authorizedBatch('void-paid', fee.id);
    await chain.advance(120);
    const before = await chain.provider.send('evm_snapshot', []);
    await sweep(batch);
    await chain.advance(700);
    await read();
    await expect(voidBatch(batch.id)).rejects.toThrow(/paid this batch out/);
    await books.mineAgain(before);
    await chain.advance(700);
    await read();
    await expect(voidBatch(batch.id)).rejects.toThrow(/paid this batch out/);
  });

  it('voids a batch whose fee moved, and pays the entry that replaced it', async () => {
    const { queries, database, propose, decide, eventOf, entriesOf, approvedBatch } = books;
    const { before, released, signedRelease, fee, entries } = await books.newFee();
    const batch = await approvedBatch('void-moved', fee.id);
    await books.mineAgain(before, signedRelease);
    const moved = await eventOf(released.hash);
    await decide((await propose(moved.id, 'RESTORE')).id);
    await books.proveEntries();
    const [replacement] = await entriesOf(moved.id);
    await expect(books.pay(replacement.id)).rejects.toThrow(/was used before/);

    // Nobody was given a withdrawal of this batch to sign, so there is nothing to wait for.
    await voidBatch(batch.id);
    const latest = await database.query(
      `SELECT DISTINCT ON (ledger_entry_id) state FROM payout_lifecycle_events
       WHERE ledger_entry_id = ANY($1) ORDER BY ledger_entry_id, id DESC`,
      [entries.map(({ id }) => id)],
    );
    expect(latest.rows.map(({ state }) => state)).toEqual(entries.map(() => 'CANCELLED'));
    expect(await approvedBatch('void-moved-second', moved.id)).toMatchObject({
      status: 'APPROVED',
    });
    expect((await queries.listStandingEntryIds([replacement.id]))[0]).toBe(replacement.id);
  });

  it('does not void a batch of version 1', async () => {
    const { queries, database, periodId } = books;
    const { rows } = await database.query(
      `INSERT INTO treasury_ledger_entries (entry_key,trade_id,tx_hash,block_number,event_name,component_type,
         amount_raw,source_timestamp,block_hash,log_index,log_address,log_identity_hash,canonicality_state,
         canonicality_verified_at)
       VALUES ('void-v1','1','0x1',1,'fee','PLATFORM_FEE','5',NOW(),'0x'||repeat('1',64),0,'0x'||repeat('1',40),
         repeat('1',64),'CANONICAL',NOW()) RETURNING id`,
    );
    const { id: batchId } = await queries.createSweepBatch({
      batchKey: 'void-v1',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: '5',
      createdBy: 'maker',
    });
    await queries.addSweepBatchEntry({
      sweepBatchId: batchId,
      ledgerEntryId: rows[0].id,
      allocatedBy: 'maker',
    });
    await expect(voidBatch(batchId)).rejects.toThrow(/Only a batch of order escrow V2/);
  });
});
