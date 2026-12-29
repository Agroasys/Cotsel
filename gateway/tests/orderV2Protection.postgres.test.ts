/** SPDX-License-Identifier: Apache-2.0 */
import type { OrderCommandView } from '../src/core/orderV2/orderCommandView';
import { id, Wallet } from 'ethers';
import { buildOrderDisputeTypedDataV2, type OrderFundingBindingV2 } from '@agroasys/sdk';
import { OrderCommandService } from '../src/core/orderV2/orderCommandService';
import { createPostgresGaslessRelayerSigningLock } from '../src/core/gaslessRelayerBroadcastLock';
import { describeOrderInstruction, parseOrderInstruction } from '../src/core/orderV2/orderCommand';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const DAY = 86_400;
const FINAL_TRANCHE = 40_000_000n;
jest.setTimeout(90_000);

(enabled ? describe : describe.skip)('a timely report keeps the payment in the escrow', () => {
  let fixture: OrderV2Fixture;
  beforeAll(async () => {
    fixture = await createOrderV2Fixture();
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => fixture?.close());

  const remaining = async (binding: OrderFundingBindingV2) =>
    (await fixture.chain.escrow.getTrade(binding.orderKey)).remaining;
  const loseNextBroadcast = () =>
    jest.spyOn(fixture.relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
  /** Records an instruction while the relayer cannot reach the chain. */
  const recordDuringOutage = async (binding: OrderFundingBindingV2, action: object) => {
    const outage = jest
      .spyOn(fixture.relayer, 'prepare')
      .mockRejectedValue(new Error('no connection'));
    const command = await fixture.instruct(binding, action);
    outage.mockRestore();
    expect(command.state).toBe('waiting');
    return command;
  };
  const expectDisputed = async (binding: OrderFundingBindingV2, dispute: OrderCommandView) => {
    await fixture.settle(dispute);
    expect((await fixture.chain.escrow.getTrade(binding.orderKey)).disputeEvidence).toBe(
      id('complaint'),
    );
    expect(await remaining(binding)).toBe(FINAL_TRANCHE);
  };
  const supplierDispute = async (binding: OrderFundingBindingV2) => {
    const { chain } = fixture;
    const expiresAt = BigInt((await chain.now()) + DAY);
    const evidence = id('supplier claim');
    const { domain, types, value } = buildOrderDisputeTypedDataV2(
      { chainId: BigInt(chain.deployment.chainId), escrow: chain.escrowAddress },
      { orderKey: binding.orderKey, fundedAgreement: binding.agreementDigest, evidence, expiresAt },
    );
    const signature = await chain.supplier.signTypedData(domain, types, value);
    return { type: 'protect_dispute', evidence, expiresAt: String(expiresAt), signature };
  };

  test('a dispute that was sent in time and reverted late still protects', async () => {
    const { actions, chain, deliver, instruct, refresh, store } = fixture;
    const binding = await deliver();
    loseNextBroadcast();
    const dispute = await instruct(binding, await actions.dispute(binding));
    expect(dispute.state).toBe('submitted');
    // The next refresh delivers the signed bytes, but the period has ended by then.
    await chain.advance(4 * DAY);
    await refresh(dispute);
    await chain.finalize();
    expect((await refresh(dispute)).state).toBe('waiting');
    expect(await store.isProtected(dispute)).toBe(true);
    expect((await instruct(binding, { type: 'release_expired' })).state).toBe('waiting');
    await expectDisputed(binding, dispute);
  });

  test('a later dispute of the other company does not replace an earlier one', async () => {
    const { actions, chain, deliver, instruct, store } = fixture;
    const binding = await deliver();
    const buyer = await recordDuringOutage(binding, await actions.dispute(binding));
    await chain.advance(4 * DAY);
    const supplier = await instruct(binding, await supplierDispute(binding));
    expect(supplier).toMatchObject({ state: 'refused', refusal: 'InspectionPeriodEnded' });
    expect((await store.get(buyer.commandId, OWNER))?.state).toBe('waiting');
    await expectDisputed(binding, buyer);
  });

  test('a company that signs again keeps the time of its first report', async () => {
    const { actions, chain, deliver, instruct, store } = fixture;
    const binding = await deliver();
    const first = await recordDuringOutage(binding, await actions.dispute(binding));
    await chain.advance(4 * DAY);
    const renewed = await instruct(binding, await actions.dispute(binding));
    expect((await store.get(first.commandId, OWNER))?.state).toBe('withdrawn');
    expect(renewed.receivedAtChainTime).toBe(first.receivedAtChainTime);
    await expectDisputed(binding, renewed);
  });

  test('a stranger cannot stop a payment with an invented dispute', async () => {
    const { actions, deliver, instruct, settle } = fixture;
    const binding = await deliver();
    const dispute = await actions.dispute(binding);
    const signature = await Wallet.createRandom().signMessage('not a company of this order');
    await expect(instruct(binding, { ...dispute, signature })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await settle(await instruct(binding, await actions.acceptance(binding)));
  });

  test('a late dispute gets its hold although the same evidence was reviewed before', async () => {
    const { actions, chain, deliver, instruct, settle } = fixture;
    const binding = await deliver();
    await settle(await instruct(binding, actions.hold('complaint')));
    await settle(await instruct(binding, await actions.resolve('complaint')));
    const dispute = await recordDuringOutage(binding, await actions.dispute(binding));
    await chain.advance(4 * DAY);
    await expectDisputed(binding, dispute);
  });

  test('a lost approval of an abandoned funding does not block a dispute', async () => {
    const { actions, chain, database, deliver, instruct, operation, service } = fixture;
    const binding = await deliver();
    const lost = jest.spyOn(fixture.relayer, 'broadcast').mockRejectedValue(new Error('timeout'));
    const funding = await service.fund(OWNER, operation(), await chain.signedRequest());
    const approvals = async () =>
      (
        await database.owner.query(
          `SELECT 1 FROM order_v2_commands WHERE action='approve_enrollment' AND state='submitted' AND order_key=$1`,
          [funding.orderKey],
        )
      ).rowCount;
    for (let wait = 0; wait < 50 && !(await approvals()); wait += 1)
      await new Promise((done) => setTimeout(done, 100));
    expect(await approvals()).toBe(1);
    lost.mockRestore();
    await expectDisputed(binding, await instruct(binding, await actions.dispute(binding)));
  });

  test('other work clears a lost dispute that nobody follows any more', async () => {
    const { actions, deliver, instruct, refresh, settle } = fixture;
    const [abandoned, next] = [await deliver(), await deliver()];
    loseNextBroadcast();
    const lost = await instruct(abandoned, await actions.dispute(abandoned));
    expect(lost.state).toBe('submitted');
    const payment = await instruct(next, await actions.acceptance(next));
    expect(payment).toMatchObject({ reason: 'An earlier relayer transaction is unresolved' });
    await expectDisputed(abandoned, await refresh(lost));
    await settle(payment);
  });

  test('other work never sends a lost payment again, only its own service does', async () => {
    const { actions, deliver, instruct, refresh, settle } = fixture;
    const [lostOrder, next] = [await deliver(), await deliver()];
    loseNextBroadcast();
    const lost = await instruct(lostOrder, await actions.acceptance(lostOrder));
    const payment = await instruct(next, await actions.acceptance(next));
    expect(payment).toMatchObject({ reason: 'An earlier relayer transaction is unresolved' });
    // An issue may be open by now that has not reached this service yet.
    expect(await remaining(lostOrder)).toBe(40_000_000n);
    await settle(await refresh(lost));
    expect(await remaining(lostOrder)).toBe(0n);
    await settle(payment);
  });

  test('a dispute takes the nonce of a V1 transaction that no node knows', async () => {
    const { actions, chain, database, deliver, instruct, relayer } = fixture;
    const binding = await deliver();
    await database.owner.query(
      `INSERT INTO gasless_transaction_outcomes (transaction_hash,application_request_id,resource_type,
        resource_id,operation,chain_id,signer_address,transaction_nonce,transaction_type,
        destination_address,value_wei,gas_limit,gas_price_wei,calldata_hash,intent_hash,outcome_status)
       VALUES ($1,'r','settlement_handoff','h','create_trade',31337,$2,$3,0,$2,0,21000,1,$1,$1,
        'broadcast_unknown')`,
      [id('v1'), chain.relayerWallet.address, await relayer.nextNonce()],
    );
    await expectDisputed(binding, await instruct(binding, await actions.dispute(binding)));
  });

  test('a dispute recorded while a payment is signed stops its broadcast', async () => {
    const { actions, chain, deliver, instruct, relayer, store } = fixture;
    const binding = await deliver();
    const action = await actions.dispute(binding);
    const sign = relayer.sign.bind(relayer);
    jest.spyOn(relayer, 'sign').mockImplementationOnce(async (transaction, command) => {
      const signed = await sign(transaction, command);
      await store.submit(describeOrderInstruction(parseOrderInstruction({ binding, action })), {
        ownerServiceId: OWNER,
        sourceOperationId: 'raced dispute',
        chainTime: await chain.now(),
      });
      return signed;
    });
    const broadcast = jest.spyOn(relayer, 'broadcast');
    const payment = await instruct(binding, await actions.acceptance(binding));
    expect(payment.state).toBe('submitted');
    expect(broadcast).not.toHaveBeenCalled();
    await expectDisputed(binding, await instruct(binding, action));
  });

  test('nothing is signed while version 1 signs with the same key', async () => {
    const { actions, database, deliver, instruct, relayer } = fixture;
    const binding = await deliver();
    const nonce = jest.spyOn(relayer, 'nextNonce');
    let dispute: Promise<OrderCommandView> | undefined;
    const action = await actions.dispute(binding);
    await createPostgresGaslessRelayerSigningLock(database.runtime).runExclusive(async () => {
      dispute = instruct(binding, action);
      await new Promise((done) => setTimeout(done, 500));
      expect(nonce).not.toHaveBeenCalled();
    });
    await expectDisputed(binding, await dispute!);
  });

  test('a pause also stops the repeat of a lost broadcast', async () => {
    const { actions, deliver, dependencies, instruct, settle } = fixture;
    const binding = await deliver();
    loseNextBroadcast();
    const payment = await instruct(binding, await actions.acceptance(binding));
    const paused = new OrderCommandService({ ...dependencies, isPaused: () => true });
    expect((await paused.refresh(OWNER, payment.commandId)).state).toBe('submitted');
    expect(await remaining(binding)).toBe(FINAL_TRANCHE);
    await settle(payment);
  });

  test('a service cannot claim an order before its owner funds it', async () => {
    const { actions, chain, fund, operation, service, settle } = fixture;
    // The intruder knows a real binding, because everything in it is public on chain.
    const other = await fund();
    await expect(
      service.instruct('intruder', 'squat', { binding: other, action: actions.hold('x') }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const request = await chain.signedRequest({}, { orderId: id('wanted order') });
    const paused = new OrderCommandService({ ...fixture.dependencies, isPaused: () => true });
    await paused.fund('intruder', 'fund', request);
    await settle(await service.fund(OWNER, operation(), request));
    await expect(service.orderState('intruder', other)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
