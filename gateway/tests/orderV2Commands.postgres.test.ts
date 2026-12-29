/** SPDX-License-Identifier: Apache-2.0 */
import { id, keccak256, Wallet } from 'ethers';
import { HELD_ORDER_EXECUTION } from '@agroasys/sdk';
import { OrderCommandService } from '../src/core/orderV2/orderCommandService';
import type { OrderRelayer } from '../src/core/orderV2/orderRelayer';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const DAY = 86_400;
jest.setTimeout(90_000);

(enabled ? describe : describe.skip)('order escrow V2 commands on real contracts', () => {
  let fixture: OrderV2Fixture;
  beforeAll(async () => {
    fixture = await createOrderV2Fixture();
  });
  beforeEach(() => {
    fixture.oracle.mode = 'normal';
    fixture.oracle.asked.length = 0;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fixture?.close());

  const withService = (
    changes: Partial<ConstructorParameters<typeof OrderCommandService>[0]>,
  ): OrderCommandService => new OrderCommandService({ ...fixture.dependencies, ...changes });

  describe('funding', () => {
    test('approves, funds once and returns the binding that two witnesses confirm', async () => {
      const { chain, service, settle, operation, relayedTransactions } = fixture;
      const request = await chain.signedRequest();
      const sent = await relayedTransactions();
      const operationId = operation();
      const first = await service.fund(OWNER, operationId, request);
      expect(first).toMatchObject({ state: 'waiting', refusal: 'EnrollmentNotApproved' });
      const funded = await settle(first);
      expect(funded.evidence?.binding).toMatchObject({
        orderKey: funded.orderKey,
        buyerAddress: request.buyerAddress,
        fundingTransactionHash: funded.transactionHash,
      });
      expect(await relayedTransactions()).toBe(sent + 2);

      // Repeats, a lost answer and a second operation id all find the same funding.
      expect(await service.fund(OWNER, operationId, request)).toEqual(funded);
      expect(await service.fund(OWNER, operation(), request)).toEqual(funded);
      expect(await relayedTransactions()).toBe(sent + 2);
    });

    test('sends nothing to an escrow with other code than the reviewed one', async () => {
      const { chain, dependencies, operation, relayedTransactions, settle } = fixture;
      const { relayer } = dependencies;
      const other = Object.assign(Object.create(relayer) as OrderRelayer, {
        deployment: { ...relayer.deployment, codehash: id('another contract') },
      });
      const request = await chain.signedRequest();
      const sent = await relayedTransactions();
      const prepare = jest.spyOn(relayer, 'prepare');
      const waiting = await withService({ relayer: other }).fund(OWNER, operation(), request);
      // No refusal: this is a failed check and not the answer of a contract.
      expect(waiting).toMatchObject({
        state: 'waiting',
        refusal: null,
        transactionHash: null,
        reason: 'The order escrow does not run its reviewed code',
      });
      expect(await relayedTransactions()).toBe(sent);
      // The request is kept, so the reviewed escrow can still take it.
      await settle(await fixture.service.fund(OWNER, operation(), request));

      const instructions = prepare.mock.calls.map(([instruction]) => instruction);
      const empty = Object.assign(Object.create(relayer) as OrderRelayer, {
        deployment: {
          ...relayer.deployment,
          escrowAddress: Wallet.createRandom().address,
          codehash: keccak256('0x'),
        },
      });
      for (const action of ['approve_enrollment', 'fund_order']) {
        const instruction = instructions.find((one) => one.action.type === action);
        if (!instruction) throw new Error(`${action} was not prepared`);
        await expect(other.prepare(instruction)).rejects.toThrow('reviewed identity');
        await expect(empty.prepare(instruction)).rejects.toThrow('no contract code');
      }
    });

    test('an unreachable terms service stops funding without losing the request', async () => {
      const { chain, operation, relayedTransactions, settle } = fixture;
      const request = await chain.signedRequest();
      const sent = await relayedTransactions();
      const outage = withService({
        requireSignedTerms: async () => {
          throw new Error('terms service is unreachable');
        },
      });
      const waiting = await outage.fund(OWNER, operation(), request);
      expect(waiting).toMatchObject({ state: 'waiting', transactionHash: null });
      expect(await relayedTransactions()).toBe(sent);
      await settle(waiting);
    });

    test('a pause and paused intake leave funding waiting', async () => {
      const { chain, operation, relayedTransactions } = fixture;
      const request = await chain.signedRequest();
      const sent = await relayedTransactions();
      const paused = withService({ isPaused: (effect) => effect === 'fund' });
      expect(await paused.fund(OWNER, operation(), request)).toMatchObject({
        state: 'waiting',
        reason: 'The relayer is paused',
      });
      expect(await relayedTransactions()).toBe(sent);
    });

    test('refuses altered terms, a foreign signature and another deployment', async () => {
      const { chain, service, operation } = fixture;
      const request = await chain.signedRequest();
      for (const altered of [
        { ...request, finalTranche: '39999999', platformFeesAmount: '5000001' },
        { ...request, supplierSignature: request.buyerSignature },
        { ...request, escrowAddress: chain.tokenAddress.toLowerCase() },
        { ...request, unexpected: true },
      ])
        await expect(async () => service.fund(OWNER, operation(), altered)).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
        });
    });

    test('new signatures replace a request only while nothing was signed for the chain', async () => {
      const { chain, operation, service, settle, store } = fixture;
      const orderId = id('reauthorized order');
      const paused = withService({ isPaused: () => true });
      const expired = await paused.fund(
        OWNER,
        operation(),
        await chain.signedRequest({}, { orderId }),
      );
      await chain.advance(60);
      const renewed = await chain.signedRequest({}, { orderId });
      const replacement = await service.fund(OWNER, operation(), renewed);
      expect((await store.get(expired.commandId, OWNER))?.state).toBe('withdrawn');
      await chain.finalize();
      expect((await service.refresh(OWNER, replacement.commandId)).state).toBe('submitted');
      await chain.advance(60);
      await expect(
        service.fund(OWNER, operation(), await chain.signedRequest({}, { orderId })),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await settle(replacement);
    });
  });

  describe('payments and protection', () => {
    test('pays an explicit acceptance once and closes the order', async () => {
      const { actions, chain, deliver, instruct, service, settle } = fixture;
      const binding = await deliver();
      const before = await service.orderState(OWNER, binding);
      expect(before).toMatchObject({
        phase: 'inspection_open',
        remaining: '40000000',
        closure: null,
      });
      const action = await actions.acceptance(binding);
      const [one, two] = await Promise.all([instruct(binding, action), instruct(binding, action)]);
      expect(two.commandId).toBe(one.commandId);
      await settle(one);
      expect(await service.orderState(OWNER, binding)).toMatchObject({
        phase: 'closed',
        remaining: '0',
        protectionRecorded: false,
        closure: { action: 'release_accepted' },
      });
      expect((await chain.escrow.getTrade(binding.orderKey)).remaining).toBe(0n);
    });

    test('a recorded correction stops a payment before the chain knows it', async () => {
      const { actions, deliver, instruct, oracle, refresh, relayedTransactions, settle } = fixture;
      const binding = await deliver();
      oracle.mode = 'lose_request';
      const hold = await instruct(binding, actions.hold('weight'));
      expect(hold.state).toBe('sending');
      const sent = await relayedTransactions();
      const payment = await instruct(binding, await actions.acceptance(binding));
      expect(payment).toMatchObject({
        state: 'waiting',
        reason: 'A dispute or correction is recorded for this order',
      });
      oracle.mode = 'normal';
      await settle(hold);
      expect((await refresh(payment)).state).toBe('waiting');
      expect(await relayedTransactions()).toBe(sent);

      // An immaterial result keeps the buyer's signature valid, so the same payment continues.
      const review = await instruct(binding, await actions.resolve('weight'));
      expect((await refresh(payment)).state).toBe('waiting');
      await settle(review);
      await settle(payment);
    });

    test('a dispute behind an unconfirmed payment waits for final evidence', async () => {
      const { actions, chain, deliver, instruct, refresh, settle } = fixture;
      const binding = await deliver();
      await chain.provider.send('evm_setAutomine', [false]);
      let payment, dispute;
      try {
        payment = await instruct(binding, await actions.acceptance(binding));
        expect(payment.state).toBe('submitted');
        dispute = await instruct(binding, await actions.dispute(binding));
        // The payment can still fail, so the dispute is not lost.
        expect(dispute).toMatchObject({ state: 'waiting', refusal: 'InvalidOrderState' });
      } finally {
        await chain.provider.send('evm_setAutomine', [true]);
      }
      await settle(payment);
      expect(await refresh(dispute)).toMatchObject({ state: 'refused', transactionHash: null });
    });

    test('a dispute stops payment by silence, and only governance can settle it', async () => {
      const { actions, chain, deliver, instruct, refresh, service, settle } = fixture;
      const binding = await deliver();
      await settle(await instruct(binding, await actions.dispute(binding)));
      await chain.advance(4 * DAY);
      const silent = await instruct(binding, { type: 'release_expired' });
      expect(silent.state).toBe('waiting');
      expect((await refresh(silent)).transactionHash).toBeNull();

      const [first, second] = chain.admins;
      const evidence = id('award');
      await (
        await chain.escrow
          .connect(first)
          .proposeResolution(binding.orderKey, 25_000_000n, 15_000_000n, evidence)
      ).wait();
      const approved = await (
        await chain.escrow.connect(second).approveResolution(await chain.escrow.resolutionCounter())
      ).wait();
      await chain.finalize();
      const hash = approved!.hash.toLowerCase();
      expect(await service.orderState(OWNER, binding, hash)).toMatchObject({
        phase: 'closed',
        closure: null,
        governedSettlement: {
          transactionHash: hash,
          supplierAmount: '25000000',
          buyerAmount: '15000000',
          feesKept: '0',
          resolution: evidence,
        },
      });
      expect(
        (await service.orderState(OWNER, binding, binding.fundingTransactionHash))
          .governedSettlement,
      ).toBeNull();
    });

    test('silence pays only after the signed period', async () => {
      const { chain, deliver, instruct, refresh, settle } = fixture;
      const binding = await deliver();
      const early = await instruct(binding, { type: 'release_expired' });
      expect(early).toMatchObject({ state: 'waiting', refusal: 'InvalidAcceptance' });
      const { inspectionEndsAt } = await chain.escrow.getTrade(binding.orderKey);
      await chain.advance(Number(inspectionEndsAt) - (await chain.now()) + 1);
      expect((await refresh(early)).state).toBe('submitted');
      await settle(early);
    });

    test('a report that arrived in time still protects after the period ended', async () => {
      const { actions, chain, deliver, instruct, refresh, relayer, settle, store } = fixture;
      const binding = await deliver();
      const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
      const dispute = await instruct(binding, await actions.dispute(binding));
      expect(dispute.state).toBe('waiting');
      outage.mockRestore();
      await chain.advance(4 * DAY);
      expect((await instruct(binding, { type: 'release_expired' })).state).toBe('waiting');

      const waiting = await refresh(dispute);
      expect(waiting).toMatchObject({ state: 'waiting', refusal: 'InspectionPeriodEnded' });
      await settle(dispute);
      const trade = await chain.escrow.getTrade(binding.orderKey);
      expect(trade.openCorrections).toBe(1n);
      expect(trade.disputeEvidence).toBe(id('complaint'));
      expect(await store.isProtected({ ...dispute })).toBe(true);
    });

    test('a claim after the period, or after payment, changes nothing', async () => {
      const { actions, chain, deliver, instruct, settle } = fixture;
      const binding = await deliver();
      await chain.advance(4 * DAY);
      const late = await instruct(binding, await actions.dispute(binding));
      expect(late).toMatchObject({ state: 'refused', refusal: 'InspectionPeriodEnded' });
      await settle(await instruct(binding, { type: 'release_expired' }));
      expect(await instruct(binding, await actions.dispute(binding, 'later'))).toMatchObject({
        state: 'refused',
        refusal: 'InvalidOrderState',
      });
      expect(await instruct(binding, actions.hold('later'))).toMatchObject({
        state: 'refused',
        refusal: 'InvalidOrderState',
      });
    });
  });

  describe('uncertain answers', () => {
    test('a lost broadcast is repeated with the same bytes and pays once', async () => {
      const { actions, deliver, instruct, refresh, relayedTransactions, relayer, settle } = fixture;
      const binding = await deliver();
      const sent = await relayedTransactions();
      const lost = jest.spyOn(relayer, 'broadcast').mockRejectedValue(new Error('timeout'));
      const payment = await instruct(binding, await actions.acceptance(binding));
      expect(payment).toMatchObject({ state: 'submitted' });
      expect((await refresh(payment)).transactionHash).toBe(payment.transactionHash);
      lost.mockRestore();
      expect((await settle(payment)).transactionHash).toBe(payment.transactionHash);
      expect(await relayedTransactions()).toBe(sent + 1);
    });

    test('a dispute takes the nonce of a payment that never arrived', async () => {
      const { actions, chain, deliver, instruct, refresh, relayer, settle } = fixture;
      const binding = await deliver();
      const lost = jest.spyOn(relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
      const payment = await instruct(binding, await actions.acceptance(binding));
      lost.mockRestore();
      const dispute = await instruct(binding, await actions.dispute(binding));
      expect(dispute.transactionNonce).toBe(payment.transactionNonce);
      // The payment is not repeated once a dispute is recorded.
      const repeat = jest.spyOn(relayer, 'broadcast');
      expect((await refresh(payment)).state).toBe('submitted');
      expect(repeat).not.toHaveBeenCalled();
      await settle(dispute);
      expect(await refresh(payment)).toMatchObject({ state: 'waiting', transactionHash: null });
      expect((await chain.escrow.getTrade(binding.orderKey)).remaining).toBe(40_000_000n);
    });

    test('a transaction that reverts on chain is final and a new operation may follow', async () => {
      const { actions, chain, deliver, instruct, refresh, relayer, service, settle } = fixture;
      const binding = await deliver();
      const lost = jest.spyOn(relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
      const payment = await instruct(binding, await actions.acceptance(binding));
      lost.mockRestore();
      // The order is held directly on chain before the signed payment arrives there.
      await (
        await chain.escrow
          .connect(chain.oracle)
          .holdForCorrection(binding.orderKey, id('direct'), 1)
      ).wait();
      await chain.provider.send('evm_setAutomine', [false]);
      await refresh(payment);
      await chain.provider.send('evm_mine', []);
      await chain.provider.send('evm_setAutomine', [true]);
      await chain.finalize();
      expect(await refresh(payment)).toMatchObject({ state: 'reverted' });
      expect(await service.orderState(OWNER, binding)).toMatchObject({
        phase: 'inspection_open',
        openCorrections: '1',
      });
      await settle(await instruct(binding, await actions.dispute(binding)));
    });

    test('a process that stops before signing is retried, and the old attempt cannot continue', async () => {
      const { actions, database, deliver, instruct, refresh, relayer, settle, store } = fixture;
      const binding = await deliver();
      const crash = jest.spyOn(relayer, 'sign').mockRejectedValue(new Error('process stopped'));
      const payment = await instruct(binding, await actions.acceptance(binding));
      expect(payment.state).toBe('sending');
      crash.mockRestore();
      expect((await refresh(payment)).state).toBe('sending');
      const stale = (await store.get(payment.commandId, OWNER))!;
      await database.owner.query(
        `UPDATE order_v2_commands SET sending_started_at=NOW()-INTERVAL '10 minutes' WHERE command_id=$1`,
        [payment.commandId],
      );
      expect((await refresh(payment)).state).toBe('waiting');
      await expect(store.recordSubmitted(stale, id('old attempt'), '0x')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await settle(payment);
    });

    test('an unanswered Oracle request is asked again and sends one transaction', async () => {
      const { actions, chain, fund, instruct, oracle, refresh, settle } = fixture;
      const binding = await fund();
      const sent = await chain.oracleTransactions();
      oracle.mode = 'lose_answer';
      const release = await instruct(binding, await actions.origin());
      expect(release).toMatchObject({ state: 'sending', transactionHash: null });
      oracle.mode = 'normal';
      expect((await refresh(release)).state).toBe('submitted');
      await settle(release);
      expect(await chain.oracleTransactions()).toBe(sent + 1);
    });

    test('after a dispute an unanswered payment request is never repeated', async () => {
      const { actions, chain, fund, instruct, oracle, refresh, settle } = fixture;
      const binding = await fund();
      oracle.mode = 'lose_request';
      const release = await instruct(binding, await actions.origin());
      expect(release.state).toBe('sending');
      oracle.mode = 'normal';
      await settle(await instruct(binding, await actions.dispute(binding)));
      oracle.asked.length = 0;
      expect((await refresh(release)).state).toBe('sending');
      expect(oracle.asked).toEqual(['observe:release_origin']);
      expect((await chain.escrow.getTrade(binding.orderKey)).remaining).toBe(112_500_000n);
    });

    test('a declined request is free again and other facts may replace it', async () => {
      const { actions, fund, instruct, oracle, settle, store } = fixture;
      const binding = await fund();
      oracle.mode = 'decline';
      const declined = await instruct(binding, await actions.origin());
      expect(declined.state).toBe('waiting');
      oracle.mode = 'normal';
      const corrected = await instruct(binding, {
        ...(await actions.origin()),
        evidence: id('corrected custody'),
      });
      expect((await store.get(declined.commandId, OWNER))?.state).toBe('withdrawn');
      await expect(
        instruct(binding, { ...(await actions.origin()), evidence: id('third version') }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await settle(corrected);
    });

    test('one endpoint is not enough evidence', async () => {
      const { actions, chain, deliver, instruct, refresh, relayer } = fixture;
      const binding = await deliver();
      const payment = await instruct(binding, await actions.acceptance(binding));
      await chain.finalize();
      const witnesses = Reflect.get(relayer, 'witnesses') as unknown[];
      const [first, second] = witnesses;
      witnesses.pop();
      expect((await refresh(payment)).state).toBe('submitted');
      witnesses.push(second);
      expect(witnesses).toEqual([first, second]);
      expect((await refresh(payment)).state).toBe('finalized');
    });
  });

  describe('boundaries', () => {
    test('the held gate refuses everything and stores nothing', async () => {
      const { actions, chain, database, fund } = fixture;
      const binding = await fund();
      const held = withService({ gate: HELD_ORDER_EXECUTION });
      const calls = [
        async () => held.fund(OWNER, 'held', await chain.signedRequest()),
        async () => held.instruct(OWNER, 'held', { binding, action: actions.hold('held') }),
        async () => held.refresh(OWNER, 'held'),
        async () => held.withdraw(OWNER, 'held', { binding, action: actions.hold('held') }),
        async () => held.orderState(OWNER, binding),
      ];
      for (const call of calls) await expect(call()).rejects.toThrow('not approved for activation');
      const stored = await database.owner.query(
        `SELECT 1 FROM order_v2_commands WHERE source_operation_id='held'`,
      );
      expect(stored.rowCount).toBe(0);
    });

    test('another service cannot read, change or join an order', async () => {
      const { actions, fund, instruct, service } = fixture;
      const binding = await fund();
      const release = await instruct(binding, await actions.origin());
      await expect(service.refresh('intruder', release.commandId)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        service.instruct('intruder', 'op', { binding, action: actions.hold('x') }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    test('a company can take back an unsent dispute, but not one that was sent', async () => {
      const { actions, deliver, instruct, relayer, service, settle } = fixture;
      const binding = await deliver();
      const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
      const dispute = await actions.dispute(binding);
      await instruct(binding, dispute, 'taken back');
      outage.mockRestore();
      const takeBack = (operation: string, action: object) =>
        service.withdraw(OWNER, operation, { binding, action });
      expect((await takeBack('taken back', dispute)).state).toBe('withdrawn');
      const acceptance = await actions.acceptance(binding);
      const payment = await instruct(binding, acceptance, 'already sent');
      // It is on its way, so the answer says so and the caller keeps following it.
      expect(await takeBack('already sent', acceptance)).toMatchObject({
        commandId: payment.commandId,
        state: 'submitted',
      });
      await settle(payment);
    });

    test('an instruction taken back before it arrived is never sent', async () => {
      const { actions, fund, instruct, oracle, service, settle } = fixture;
      const binding = await fund();
      const release = await actions.origin();
      const instruction = { binding, action: release };
      expect((await service.withdraw(OWNER, 'overtaken', instruction)).state).toBe('withdrawn');
      expect((await instruct(binding, release, 'overtaken')).state).toBe('withdrawn');
      expect(oracle.asked).not.toContain('execute:release_origin');
      await settle(await instruct(binding, release));
    });

    test('the database protects identity, history and the single payment', async () => {
      const { database, deliver, instruct, actions, settle } = fixture;
      const binding = await deliver();
      const payment = await settle(await instruct(binding, await actions.acceptance(binding)));
      const run = (sql: string) => database.owner.query(sql, [payment.commandId]);
      await expect(
        run(`UPDATE order_v2_commands SET order_key='0x${'1'.repeat(64)}' WHERE command_id=$1`),
      ).rejects.toThrow('identity_immutable');
      await expect(
        run(`UPDATE order_v2_commands SET reason='changed' WHERE command_id=$1`),
      ).rejects.toThrow('terminal');
      await expect(run('DELETE FROM order_v2_commands WHERE command_id=$1')).rejects.toThrow(
        'history_immutable',
      );
    });
  });
});
