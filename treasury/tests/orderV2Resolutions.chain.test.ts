/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Resolving order escrow V2 exceptions: one person proposes, another decides, the chain is asked both times.
 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { id } from 'ethers';
import { DAY, startOrderV2Books, TERMS, type OrderV2Books } from './helpers/orderV2Books';
import { runPostgresIntegrationTests } from './helpers/treasuryPostgres';

const suite =
  runPostgresIntegrationTests && process.env.RUN_TREASURY_ORDER_CHAIN === 'true'
    ? describe
    : describe.skip;

suite('resolutions of order escrow V2 fee events (postgres)', () => {
  jest.setTimeout(180_000);
  let books: OrderV2Books;
  beforeAll(async () => {
    books = await startOrderV2Books('treasury_order_v2_resolve');
  });
  afterAll(() => books?.stop());

  it('books a fee without a signed division only by an exact, independently approved one', async () => {
    const {
      chain,
      database,
      queries,
      treasury,
      periodId,
      closeIssues,
      read,
      expectBalanced,
      eventOf,
      propose,
      decide,
      entriesOf,
      proveEntries,
    } = books;
    const { orderKey } = await chain.fund({ feesKeptBeforeOrigin: 4_000_000n }, TERMS);
    await chain.advance(8 * DAY);
    const oracle = chain.escrow.connect(chain.oracle);
    await (await oracle.recordDeadlineNotice(orderKey, 0, id('delivered notice'))).wait();
    await chain.advance(6 * DAY);
    const sent = await oracle.refundUnperformed(orderKey, id('nothing was handed over'));
    await sent.wait();
    await read();
    const event = await eventOf(sent.hash);
    expect(event).toMatchObject({ standing: 'QUARANTINED', amount_raw: '4000000' });
    expect(await closeIssues()).toEqual(['ORDER_V2_FEE_QUARANTINED']);

    await expect(propose(event.id, 'RESTORE')).rejects.toThrow(/does not divide this fee/);
    await expect(propose(event.id, 'REVERSE')).rejects.toThrow(/needs an event that is BOOKED/);
    const split = (platform: string, support: string) => ({
      components: [
        { componentType: 'PLATFORM_FEE', amountRaw: platform },
        { componentType: 'SETTLEMENT_SUPPORT_FEE', amountRaw: support },
      ],
    });
    for (const [platform, support] of [
      ['2999999', '1000000'],
      ['3000001', '1000000'],
    ])
      await expect(propose(event.id, 'ADJUST', split(platform, support))).rejects.toThrow(
        /kept exactly 4000000/,
      );
    await expect(propose(event.id, 'ADJUST', split('4000000', '0'))).rejects.toThrow(/positive/);

    const first = await propose(event.id, 'ADJUST', split('3000000', '1000000'));
    const second = await propose(event.id, 'ADJUST', split('1000000', '3000000'));
    for (const same of [
      'service:gateway::treasury-maker',
      'treasury-maker',
      `treasury-maker|${treasury.address}`,
      'service:gateway::treasury-maker|maker@example.com',
    ])
      await expect(decide(first.id, 'APPROVED', same)).rejects.toThrow(/different person/);
    expect(await entriesOf(event.id)).toEqual([]);

    const both = await Promise.allSettled([decide(first.id), decide(second.id)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    const booked = await entriesOf(event.id);
    expect(booked.map(({ amount_raw }) => amount_raw).sort()).toEqual(['1000000', '3000000']);
    expect(await closeIssues()).toEqual([]);
    await expectBalanced();

    // Somebody cancelled one of the two payouts before. That must not leave the fee without a way out.
    await queries.appendPayoutState({ ledgerEntryId: booked[0].id, state: 'CANCELLED' });
    const reversal = await propose(event.id, 'REVERSE');
    await decide(reversal.id);
    const cancelled = await database.query(
      `SELECT ledger_entry_id FROM payout_lifecycle_events WHERE state = 'CANCELLED' AND ledger_entry_id = ANY($1)
       ORDER BY ledger_entry_id`,
      [booked.map(({ id: entryId }) => entryId)],
    );
    expect(cancelled.rows.map(({ ledger_entry_id }) => ledger_entry_id)).toEqual(
      booked.map(({ id: entryId }) => entryId),
    );
    await expect(decide(reversal.id)).rejects.toThrow(/decided before/);
    expect((await entriesOf(event.id)).map(({ reversed }) => reversed)).toEqual([
      reversal.id,
      reversal.id,
    ]);
    expect(await queries.findOrderV2FeeEvent(event.id)).toMatchObject({ standing: 'QUARANTINED' });
    expect(await closeIssues()).toEqual(['ORDER_V2_FEE_QUARANTINED']);
    await proveEntries();
    const batch = await queries.createSweepBatch({
      batchKey: 'reversed',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: '1000000',
      createdBy: 'maker',
    });
    await expect(
      queries.addSweepBatchEntry({
        sweepBatchId: batch.id,
        ledgerEntryId: booked[0].id,
        allocatedBy: 'maker',
      }),
    ).rejects.toThrow(/was reversed/);
    const again = await propose(event.id, 'ADJUST', split('3000000', '1000000'));
    await decide(again.id);
    expect(await entriesOf(event.id)).toHaveLength(4);
    expect(await closeIssues()).toEqual([]);
    await expectBalanced();

    await expect(
      database.query('DELETE FROM treasury_order_v2_resolution_decisions'),
    ).rejects.toThrow(/append-only/);
    await expect(
      database.query(`UPDATE treasury_order_v2_resolutions SET reason = 'other'`),
    ).rejects.toThrow(/append-only/);
    await expect(
      database.query(
        'UPDATE treasury_ledger_entries SET reversed_by_resolution_id = NULL WHERE id = $1',
        [booked[0].id],
      ),
    ).rejects.toThrow(/final/);
  });

  it('closes a batch whose fee and withdrawal both moved, and never pays that fee again', async () => {
    const {
      chain,
      queries,
      periodId,
      closeIssues,
      signedOf,
      release,
      read,
      expectBalanced,
      eventOf,
      propose,
      decide,
      entriesOf,
      proveEntries,
      approvedBatch,
      sweep,
      match,
      closeBatch,
      stored,
    } = books;
    const { orderKey } = await chain.fund({}, TERMS);
    const before = await chain.provider.send('evm_snapshot', []);
    const released = await release(orderKey);
    const signedRelease = await signedOf(released);
    await read();
    const first = await eventOf(released.hash);
    const batch = await approvedBatch('moved', first.id);
    await chain.advance(120);
    const swept = await sweep(batch);
    const signedSweep = await signedOf(swept.sent);
    await read();
    await match(batch, swept);
    expect(await closeIssues()).toEqual([]);
    const [paidOut] = await entriesOf(first.id);
    for (const state of ['READY_FOR_EXTERNAL_HANDOFF', 'AWAITING_EXTERNAL_CONFIRMATION'] as const)
      await queries.appendPayoutState({ ledgerEntryId: paidOut.id, state });
    const original = await stored(batch.id);

    await chain.provider.send('evm_revert', [before]);
    for (const signed of [signedRelease, signedSweep]) {
      await chain.advance(150);
      await chain.provider.send('eth_sendRawTransaction', [signed]);
    }
    await read();
    await expectBalanced();
    const fee = await eventOf(released.hash);
    const withdrawal = await eventOf(swept.receipt.hash);
    expect([fee.standing, withdrawal.standing]).toEqual(['QUARANTINED', 'UNMATCHED']);
    expect(await closeIssues()).toEqual([
      'ORDER_V2_FEE_LEFT_CHAIN',
      'ORDER_V2_FEE_QUARANTINED',
      'ORDER_V2_SWEEP_LEFT_CHAIN',
      'ORDER_V2_SWEEP_UNMATCHED',
    ]);
    await expect(closeBatch(batch.id)).rejects.toThrow();

    const sameSplit = {
      components: [{ componentType: 'PLATFORM_FEE', amountRaw: '14000000' }],
    };
    await expect(propose(fee.id, 'ADJUST', sameSplit)).rejects.toThrow(/propose RESTORE/);
    await decide((await propose(withdrawal.id, 'REBIND_SWEEP')).id);
    await proveEntries();
    // The withdrawal is explained again, but its fee is not.
    await expect(closeBatch(batch.id)).rejects.toThrow(/not proven canonical/);
    await decide((await propose(fee.id, 'RESTORE')).id);
    await proveEntries();
    expect(await closeIssues()).toEqual([]);
    await expectBalanced();

    const [restored] = await entriesOf(fee.id);
    const second = await queries.createSweepBatch({
      batchKey: 'pay again',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: restored.amount_raw,
      createdBy: 'maker',
    });
    await expect(
      queries.addSweepBatchEntry({
        sweepBatchId: second.id,
        ledgerEntryId: restored.id,
        allocatedBy: 'maker',
      }),
    ).rejects.toThrow(/was used before/);
    expect(restored.component_type).toBe(paidOut.component_type);
    await expect(
      queries.appendPayoutState({
        ledgerEntryId: restored.id,
        state: 'READY_FOR_EXTERNAL_HANDOFF',
      }),
    ).rejects.toThrow(/was used before/);
    expect((await closeBatch(batch.id)).status).toBe('CLOSED');
    expect(await stored(batch.id)).toEqual(original);
    expect((await queries.listOrderV2EntriesNotCounted()).has(restored.id)).toBe(true);
  });

  it('keeps a withdrawal that disappeared blocked, with no way to approve it or pay again', async () => {
    const {
      chain,
      queries,
      periodId,
      closeIssues,
      release,
      read,
      expectBalanced,
      eventOf,
      propose,
      decide,
      entriesOf,
      approvedBatch,
      sweep,
      match,
      closeBatch,
    } = books;
    const { orderKey } = await chain.fund({}, TERMS);
    const released = await release(orderKey);
    await read();
    const fee = await eventOf(released.hash);
    const batch = await approvedBatch('vanished', fee.id);
    await chain.advance(120);
    const before = await chain.provider.send('evm_snapshot', []);
    const swept = await sweep(batch);
    await read();
    await match(batch, swept);
    await chain.provider.send('evm_revert', [before]);
    await chain.advance(7);
    await read();

    const gone = await eventOf(swept.receipt.hash);
    expect(gone.standing).toBe('ORPHANED');
    expect(await closeIssues()).toEqual(['ORDER_V2_SWEEP_LEFT_CHAIN']);
    await expect(propose(gone.id, 'REBIND_SWEEP')).rejects.toThrow(/needs an event/);
    await expect(closeBatch(batch.id)).rejects.toThrow(/has not read this sweep/);
    const [entry] = await entriesOf(fee.id);
    const other = await queries.createSweepBatch({
      batchKey: 'instead',
      accountingPeriodId: periodId,
      assetSymbol: 'USDC',
      expectedTotalRaw: entry.amount_raw,
      createdBy: 'maker',
    });
    await expect(
      queries.addSweepBatchEntry({
        sweepBatchId: other.id,
        ledgerEntryId: entry.id,
        allocatedBy: 'maker',
      }),
    ).rejects.toThrow(/already allocated/);
    await expect(propose(fee.id, 'REVERSE').then(({ id: one }) => decide(one))).rejects.toThrow(
      /has cannot be reversed/,
    );
    await expectBalanced();
    await decide((await propose(gone.id, 'ESCALATE', { finding: 'UNKNOWN_WITHDRAWAL' })).id);
    expect(await closeIssues()).toEqual(['ORDER_V2_SWEEP_LEFT_CHAIN']);
  });

  it('holds an order for custody from the proposal until another person rejects the finding', async () => {
    const {
      chain,
      queries,
      closeIssues,
      release,
      read,
      eventOf,
      propose,
      decide,
      entriesOf,
      approvedBatch,
    } = books;
    const known = await closeIssues();
    const { orderKey } = await chain.fund({}, TERMS);
    const released = await release(orderKey);
    await read();
    const fee = await eventOf(released.hash);
    const finding = await propose(fee.id, 'ESCALATE', { finding: 'UNAUTHORIZED_WITHDRAWAL' });
    expect(await closeIssues()).toEqual(['ORDER_V2_HELD_FOR_CUSTODY', ...known].sort());
    await expect(approvedBatch('held', fee.id)).rejects.toThrow(/custody and security/);
    await expect(propose(fee.id, 'REVERSE')).rejects.toThrow(/custody and security/);
    const [entry] = await entriesOf(fee.id);
    await expect(
      queries.appendPayoutState({ ledgerEntryId: entry.id, state: 'READY_FOR_EXTERNAL_HANDOFF' }),
    ).rejects.toThrow(/custody and security/);
    await expect(decide(finding.id, 'REJECTED', 'treasury-maker')).rejects.toThrow(/different/);
    await decide(finding.id, 'REJECTED');
    expect(await closeIssues()).toEqual(known);

    const batch = await approvedBatch('held later', fee.id);
    await decide((await propose(fee.id, 'ESCALATE', { finding: 'UNCERTAIN_SIGNING' })).id);
    const { authorizeSweepExecution } =
      await import('../src/database/queries/sweepBatchTransitions');
    await expect(authorizeSweepExecution(batch.id, 'executor')).rejects.toThrow(
      /held for custody and security/,
    );
    expect(await queries.listHeldOrderV2Entries([entry.id])).toEqual(new Set([entry.id]));
  });

  it('names no batch for a withdrawal that Treasury never prepared', async () => {
    const { chain, database, queries, treasury, closeIssues, read, propose, decide } = books;
    await (
      await chain.escrow
        .connect(treasury)
        .claimTreasuryExact(id('stray'), 1_000_000n, treasury.address, (await chain.now()) + 600)
    ).wait();
    await read();
    const { rows } = await database.query(
      `SELECT id FROM treasury_order_v2_fee_events WHERE sweep_batch_reference = $1`,
      [id('stray')],
    );
    const stray = rows[0].id;
    await expect(propose(stray, 'REBIND_SWEEP')).rejects.toThrow(/No executed batch/);
    for (const finding of ['WRONGLY_ATTRIBUTED', 'APPROVED_RECOVERY'] as const)
      await decide((await propose(stray, 'ESCALATE', { finding })).id);
    expect(await closeIssues()).toContain('ORDER_V2_SWEEP_UNMATCHED');
    const listed = await queries.listOrderV2Exceptions({ limit: 50, offset: 0 });
    expect(listed.find(({ id: one }) => one === stray)?.resolutions).toHaveLength(2);
  });

  it('stops a batch at a withdrawal that is held, before and after its execution', async () => {
    const {
      chain,
      closeIssues,
      release,
      read,
      eventOf,
      propose,
      decide,
      approvedBatch,
      sweep,
      match,
      closeBatch,
    } = books;
    const { orderKey } = await chain.fund({}, TERMS);
    const released = await release(orderKey);
    await read();
    const fee = await eventOf(released.hash);
    const batch = await approvedBatch('reported', fee.id);
    await chain.advance(120);
    const swept = await sweep(batch);
    await read();
    const withdrawal = await eventOf(swept.receipt.hash);
    const report = () => propose(withdrawal.id, 'ESCALATE', { finding: 'UNAUTHORIZED_WITHDRAWAL' });
    const first = await report();
    await expect(match(batch, swept)).rejects.toThrow(/held for custody and security/);
    await decide(first.id, 'REJECTED');
    expect((await match(batch, swept)).status).toBe('EXECUTED');

    await decide((await report()).id);
    await expect(closeBatch(batch.id)).rejects.toThrow(/held for custody and security/);
    expect(await closeIssues()).toContain('ORDER_V2_HELD_FOR_CUSTODY');
  });

  it('serves exceptions, proposals and decisions over HTTP', async () => {
    const { chain } = books;
    const { config } = await import('../src/config');
    const { createRouter } = await import('../src/api/routes');
    const { TreasuryController } = await import('../src/api/controller');
    const { orderEscrowV2, rpcUrl, usdcAddress } = config;
    Object.assign(config, {
      rpcUrl: chain.provider._getConnection().url,
      usdcAddress: chain.tokenAddress,
    });
    const app = express().use(express.json());
    app.use(createRouter(new TreasuryController()));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const request = async (path: string, body?: object) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const internal = (path: string, body: object) => request(`/internal/order-v2${path}`, body);
    try {
      const listed = await request('/order-v2/exceptions?limit=200');
      expect(listed.status).toBe(200);
      const open = listed.body.data.find(
        ({ standing }: { standing: string }) => standing === 'UNMATCHED',
      );
      expect((await request('/order-v2/exceptions?limit=0')).status).toBe(400);
      const valid = {
        action: 'ESCALATE',
        finding: 'UNKNOWN_WITHDRAWAL',
        reason: 'No one asked for it',
        evidenceReference: 'case-2',
        actor: 'maker-http',
      };
      const resolutions = `/fee-events/${open.id}/resolutions`;

      config.orderEscrowV2 = null;
      expect(await internal(resolutions, valid)).toMatchObject({ status: 409 });
      config.orderEscrowV2 = orderEscrowV2;
      for (const wrong of [
        { action: 'MARK_RECONCILED' },
        { finding: 'FINE' },
        { finding: undefined },
        { evidenceReference: '' },
        { components: 'all' },
        { components: [{ componentType: 'PLATFORM_FEE', amountRaw: '1' }] },
      ])
        expect(await internal(resolutions, { ...valid, ...wrong })).toMatchObject({ status: 400 });

      const proposed = await internal(resolutions, valid);
      expect(proposed).toMatchObject({
        status: 201,
        body: { data: { action: 'ESCALATE', proposed_by: 'maker-http', decision: null } },
      });
      const decision = `/resolutions/${proposed.body.data.id}/decision`;
      const approve = { decision: 'APPROVED', actor: 'checker-http', note: 'Confirmed' };
      expect((await internal(decision, { ...approve, decision: 'FORCED' })).status).toBe(400);
      expect((await internal(decision, { ...approve, actor: 'maker-http' })).status).toBe(400);
      expect(await internal(decision, approve)).toMatchObject({
        status: 200,
        body: { data: { decision: 'APPROVED', decided_by: 'checker-http', note: 'Confirmed' } },
      });
    } finally {
      Object.assign(config, { orderEscrowV2, rpcUrl, usdcAddress });
      server.close();
      server.closeAllConnections();
    }
  });
});
