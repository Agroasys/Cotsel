/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderCommandView } from '../src/core/orderV2/orderCommandView';
import { Signature, type JsonRpcPayload } from 'ethers';
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import { FreightExcludedError } from '../src/core/orderV2/orderSignedTerms';
import { OrderCommandService } from '../src/core/orderV2/orderCommandService';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const DAY = 86_400;
jest.setTimeout(90_000);

(enabled ? describe : describe.skip)('one stopped order does not stop the others', () => {
  let fixture: OrderV2Fixture;
  beforeAll(async () => {
    fixture = await createOrderV2Fixture();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fixture?.close());

  const loseNextBroadcast = () =>
    jest.spyOn(fixture.relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
  const disputed = async (binding: OrderFundingBindingV2, dispute: OrderCommandView) => {
    await fixture.settle(dispute);
    const trade = await fixture.chain.escrow.getTrade(binding.orderKey);
    expect(BigInt(trade.disputeEvidence)).not.toBe(0n);
  };

  test('keeps signed funding observable without resending it against the registered terms', async () => {
    const { chain, service, operation, refresh, relayer, dependencies } = fixture;
    // Approval is queued asynchronously. Wait for the actual send before losing funding.
    const send = relayer.broadcast.bind(relayer);
    const approved = new Promise<void>((resolve, reject) => {
      jest.spyOn(relayer, 'broadcast').mockImplementationOnce(async (raw) => {
        await send(raw).then(resolve, reject);
      });
    });
    const first = await service.fund(OWNER, operation(), await chain.signedRequest());
    await approved;
    await chain.finalize();
    const broadcast = loseNextBroadcast();
    const uncertain = await refresh(first);
    expect(uncertain.state).toBe('submitted');
    expect(uncertain.transactionHash).toBeTruthy();
    const check = jest.fn().mockRejectedValue(new FreightExcludedError());
    const guarded = new OrderCommandService({ ...dependencies, requireSignedTerms: check });
    const [signed] = broadcast.mock.calls[broadcast.mock.calls.length - 1];
    broadcast.mockClear();
    const observed = await guarded.refresh(OWNER, uncertain.commandId);
    expect(observed).toMatchObject({
      state: 'submitted',
      transactionHash: uncertain.transactionHash,
    });
    expect(broadcast.mock.calls.length).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);
    // The original bytes can still arrive independently. Never refuse this command.
    await chain.provider.broadcastTransaction(signed);
    await chain.finalize();
    expect((await guarded.refresh(OWNER, uncertain.commandId)).state).toBe('finalized');
  });

  test('other orders take the nonce of a lost payment that a correction stopped', async () => {
    const { actions, chain, deliver, instruct, refresh, settle } = fixture;
    const [stopped, other] = [await deliver(), await deliver()];
    loseNextBroadcast();
    const lost = await instruct(stopped, await actions.acceptance(stopped));
    await settle(await instruct(stopped, actions.hold('review')));
    await settle(await instruct(other, await actions.acceptance(other)));
    expect((await chain.escrow.getTrade(stopped.orderKey)).remaining).toBe(40_000_000n);
    // The nonce is used, so the stopped payment is free again and runs after the review.
    expect((await refresh(lost)).state).toBe('waiting');
    // What proved it stays with the payment, also when it is sent again.
    const proof = async () => {
      const { rows } = await fixture.database.owner.query<{ proof: unknown[] }>(
        'SELECT nonce_replacements AS proof FROM order_v2_commands WHERE command_id=$1',
        [lost.commandId],
      );
      return rows[0].proof;
    };
    const [replaced, ...more] = await proof();
    expect(more).toEqual([]);
    expect(replaced).toMatchObject({
      transactionHash: lost.transactionHash,
      nonce: lost.transactionNonce,
      replacedBy: { hash: expect.stringMatching(/^0x/), blockNumber: expect.any(Number) },
    });
    await settle(await instruct(stopped, actions.resolve('review')));
    await settle(lost);
    expect(await proof()).toEqual([replaced]);
  });

  test('two lost payments with one nonce do not wait for each other', async () => {
    const { actions, chain, deliver, instruct, refresh, settle } = fixture;
    const [held, second, third] = [await deliver(), await deliver(), await deliver()];
    loseNextBroadcast();
    const first = await instruct(held, await actions.acceptance(held));
    await settle(await instruct(held, actions.hold('one nonce')));
    loseNextBroadcast();
    const lost = await instruct(second, await actions.acceptance(second));
    expect(lost.transactionNonce).toBe(first.transactionNonce);
    const waiting = await instruct(third, await actions.acceptance(third));
    // The first payment lost its nonce for good, so asking for it again must not stop the second one.
    await refresh(first);
    await settle(lost);
    await settle(waiting);
    const review = await instruct(held, actions.resolve('one nonce'));
    expect((await refresh(first)).transactionHash).toBeNull();
    await settle(review);
    await settle(first);
    expect((await chain.escrow.getTrade(held.orderKey)).remaining).toBe(0n);
  });

  test('a lost payment does not claim its nonce back when a dispute is taken back', async () => {
    const { actions, deliver, instruct, refresh, relayer, service, settle } = fixture;
    const [disputed, other] = [await deliver(), await deliver()];
    loseNextBroadcast();
    const first = await instruct(disputed, await actions.acceptance(disputed));
    const action = await actions.dispute(disputed);
    const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
    await instruct(disputed, action, 'never sent');
    outage.mockRestore();
    loseNextBroadcast();
    const lost = await instruct(other, await actions.acceptance(other));
    expect(lost.transactionNonce).toBe(first.transactionNonce);
    await service.withdraw(OWNER, 'never sent', { binding: disputed, action });
    await refresh(first);
    await settle(lost);
    await settle(first);
  });

  test('a lost payment that its service gave up makes room for other orders', async () => {
    const { actions, chain, deliver, instruct, service, settle } = fixture;
    const [binding, other] = [await deliver(), await deliver()];
    const action = await actions.acceptance(binding);
    loseNextBroadcast();
    await instruct(binding, action, 'given up');
    const giveUp = () => service.withdraw(OWNER, 'given up', { binding, action });
    expect((await giveUp()).state).toBe('submitted');
    await settle(await instruct(other, await actions.acceptance(other)));
    // Its nonce is used, so now it is certain that it never runs.
    expect((await giveUp()).state).toBe('waiting');
    expect((await giveUp()).state).toBe('withdrawn');
    expect((await chain.escrow.getTrade(binding.orderKey)).remaining).toBe(40_000_000n);
  });

  test('a payment that was given up runs when its service wants it again', async () => {
    const { actions, deliver, instruct, service, settle } = fixture;
    const binding = await deliver();
    const action = await actions.acceptance(binding);
    loseNextBroadcast();
    const lost = await instruct(binding, action, 'wanted again');
    await service.withdraw(OWNER, 'wanted again', { binding, action });
    const paid = await settle(lost);
    expect(paid.transactionHash).toBe(lost.transactionHash);
  });

  test('a review waits until a lost silent payment can never run', async () => {
    const { actions, chain, deliver, instruct, refresh, service, settle } = fixture;
    const binding = await deliver();
    await chain.advance(3 * DAY + 60);
    const signed: string[] = [];
    jest.spyOn(fixture.relayer, 'broadcast').mockImplementationOnce((raw) => {
      signed.push(raw);
      return Promise.reject(new Error('timeout'));
    });
    const action = { type: 'release_expired' };
    expect((await instruct(binding, action, 'lost silence')).state).toBe('submitted');
    const observe = () => service.withdraw(OWNER, 'lost silence', { binding, action });
    const remaining = async () => (await chain.escrow.getTrade(binding.orderKey)).remaining;
    // Asking about it never sends it again. Its service has to want that.
    await observe();
    await chain.finalize();
    expect(await remaining()).toBe(40_000_000n);

    await settle(await instruct(binding, actions.hold('late report', await chain.now())));
    const review = await instruct(binding, actions.resolve('late report'));
    expect(review).toMatchObject({
      state: 'waiting',
      reason: 'Another payment of this order is unresolved',
    });
    // The hold refuses the payment on chain, so sending it now only uses up its nonce.
    await chain.finalize();
    expect((await observe()).state).toBe('reverted');
    await settle(await refresh(review));
    await expect(chain.provider.broadcastTransaction(signed[0])).rejects.toThrow();
    await chain.finalize();
    expect(await remaining()).toBe(40_000_000n);
  });

  test('a dispute whose signing failed does not block the dispute of another order', async () => {
    const { actions, deliver, instruct, relayer } = fixture;
    const [first, second] = [await deliver(), await deliver()];
    jest.spyOn(relayer, 'sign').mockRejectedValueOnce(new Error('signer stopped'));
    const failed = await instruct(first, await actions.dispute(first));
    expect(failed).toMatchObject({ state: 'sending', transactionHash: null });
    await disputed(second, await instruct(second, await actions.dispute(second)));
  });

  test('signed bytes and company signatures never reach the log', async () => {
    const { actions, chain, deliver, instruct, relayer, settle } = fixture;
    const binding = await deliver();
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const)
      jest.spyOn(console, level).mockImplementation((line) => void lines.push(String(line)));
    const { provider } = chain;
    const answer = Reflect.get(provider, '_send').bind(provider);
    const node = jest.spyOn(provider as never, '_send').mockImplementation((async (
      payload: JsonRpcPayload | JsonRpcPayload[],
    ) => {
      const asked = [payload].flat();
      return asked.some((call) => call.method === 'eth_sendRawTransaction')
        ? asked.map(({ id }) => ({ id, error: { code: -32000, message: 'internal error' } }))
        : answer(payload);
    }) as never);
    const signed = jest.spyOn(relayer, 'sign');
    const acceptance = await actions.acceptance(binding);
    const payment = await instruct(binding, acceptance);
    expect(payment.state).toBe('submitted');
    node.mockRestore();
    const { raw } = await signed.mock.results[0].value;
    const log = lines.join('\n');
    expect(log).toContain('Order broadcast has no clear answer');
    expect(log).not.toContain(acceptance.signature.slice(2, 60));
    expect(log).not.toContain(raw.slice(2, 60));
    jest.restoreAllMocks();
    await settle(payment);
  });

  test('a compact dispute signature reaches the contract in the form that it accepts', async () => {
    const { actions, deliver, instruct } = fixture;
    const binding = await deliver();
    const dispute = await actions.dispute(binding);
    const signature = Signature.from(dispute.signature).compactSerialized;
    await disputed(binding, await instruct(binding, { ...dispute, signature }));
  });

  test('an expired signature is refused, but a stored instruction stays readable', async () => {
    const { actions, chain, deliver, instruct, relayer, service } = fixture;
    const binding = await deliver();
    const acceptance = await actions.acceptance(binding);
    const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
    const stored = await instruct(binding, acceptance, 'expires while it waits');
    outage.mockRestore();
    await chain.advance(2 * DAY);
    await expect(instruct(binding, acceptance)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const again = await instruct(binding, acceptance, 'expires while it waits');
    expect(again.commandId).toBe(stored.commandId);
    const instruction = { binding, action: acceptance };
    expect((await service.withdraw(OWNER, 'expires while it waits', instruction)).state).toBe(
      'withdrawn',
    );
  });

  test('a repeated dispute does not push out a transaction that uses its nonce', async () => {
    const { actions, chain, deliver, instruct, refresh, settle } = fixture;
    const binding = await deliver();
    loseNextBroadcast();
    const dispute = await instruct(binding, await actions.dispute(binding));
    await chain.provider.send('evm_setAutomine', [false]);
    const other = await chain.relayerWallet.sendTransaction({
      to: chain.relayerWallet.address,
      nonce: dispute.transactionNonce,
      gasLimit: 21_000n,
      maxFeePerGas: 500_000_000n,
      maxPriorityFeePerGas: 400_000_000n,
    });
    await refresh(dispute);
    await chain.provider.send('evm_setAutomine', [true]);
    await chain.provider.send('evm_mine', []);
    expect((await chain.provider.getTransactionReceipt(other.hash))?.status).toBe(1);
    await settle(dispute);
  });

  test('a pause stops the first send through the Oracle, but not a hold', async () => {
    const { actions, chain, dependencies, fund, operation, settle } = fixture;
    const binding = await fund();
    const paused = new OrderCommandService({ ...dependencies, isPaused: () => true });
    const sent = await chain.oracleTransactions();
    const action = await actions.origin();
    const payment = await paused.instruct(OWNER, operation(), { binding, action });
    expect(payment).toMatchObject({ state: 'waiting', reason: 'New sends are paused' });
    expect(await chain.oracleTransactions()).toBe(sent);
    await settle(payment);
    const hold = { binding, action: actions.hold('during a pause') };
    expect((await paused.instruct(OWNER, operation(), hold)).state).toBe('submitted');
  });

  test('a dispute that is taken back names the hold that it left behind', async () => {
    const { actions, chain, deliver, instruct, refresh, relayer, service, settle } = fixture;
    const binding = await deliver();
    const action = await actions.dispute(binding);
    const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
    const dispute = await instruct(binding, action, 'late dispute');
    outage.mockRestore();
    await chain.advance(4 * DAY);
    expect((await refresh(dispute)).refusal).toBe('InspectionPeriodEnded');
    expect((await service.withdraw(OWNER, 'late dispute', { binding, action })).state).toBe(
      'withdrawn',
    );
    await chain.finalize();
    const { leftoverHolds, openCorrections } = await service.orderState(OWNER, binding);
    expect([leftoverHolds.length, openCorrections]).toEqual([1, '1']);
    const review = { ...actions.resolve('unused'), correction: leftoverHolds[0] };
    await settle(await instruct(binding, review));
    expect((await service.orderState(OWNER, binding)).leftoverHolds).toEqual([]);
    await settle(await instruct(binding, { type: 'release_expired' }));
  });

  test('the same report keeps its first time after it was taken back', async () => {
    const { actions, chain, deliver, instruct, relayer, service } = fixture;
    const binding = await deliver();
    const action = await actions.dispute(binding);
    const outage = jest.spyOn(relayer, 'prepare').mockRejectedValue(new Error('no connection'));
    const first = await instruct(binding, action, 'first report');
    outage.mockRestore();
    await service.withdraw(OWNER, 'first report', { binding, action });
    await chain.advance(4 * DAY);
    const again = await instruct(binding, await actions.dispute(binding));
    expect(again.receivedAtChainTime).toBe(first.receivedAtChainTime);
    await disputed(binding, again);
  });
});
