/** SPDX-License-Identifier: Apache-2.0 */
import { id } from 'ethers';
import type { OrderFundingBindingV2 } from '@agroasys/sdk';
import type { ManagedSignerRequest } from '../src/core/managedSignerTransport';
import { createPostgresGaslessNonceReservationStore } from '../src/core/gaslessNonceReservationStore';
import { startManagedRelayer } from './helpers/localManagedRelayer';
import { createOrderV2Fixture, OWNER, type OrderV2Fixture } from './helpers/orderV2Fixture';

const enabled =
  Boolean(process.env.SETTLEMENT_ACTIVITY_DATABASE_URL) &&
  process.env.RUN_GATEWAY_ORDER_CHAIN === 'true';
const FINAL_PAYMENT = 40_000_000n;
jest.setTimeout(90_000);

/** The relayer service signs each nonce once, so nothing here may depend on a replacement. */
(enabled ? describe : describe.skip)('order commands signed by the managed relayer', () => {
  let fixture: OrderV2Fixture;
  let relayerService: Awaited<ReturnType<typeof startManagedRelayer>>;

  beforeEach(async () => {
    fixture = await createOrderV2Fixture(undefined, async (chain, database) => {
      relayerService = await startManagedRelayer(chain, database);
      return relayerService.signer;
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await relayerService?.close();
    await fixture?.close();
  });

  const remaining = async ({ orderKey }: OrderFundingBindingV2) =>
    (await fixture.chain.escrow.getTrade(orderKey)).remaining;
  const isDisputed = async ({ orderKey }: OrderFundingBindingV2) =>
    BigInt((await fixture.chain.escrow.getTrade(orderKey)).disputeEvidence) !== 0n;
  /** The transaction is signed, but no node ever receives it. */
  const loseNextBroadcast = () =>
    jest.spyOn(fixture.relayer, 'broadcast').mockRejectedValueOnce(new Error('timeout'));
  const signedNonces = () =>
    relayerService.control.signed.map(({ transaction }) => transaction.nonce);

  test('one order is funded, delivered, accepted and paid', async () => {
    const { actions, deliver, instruct, settle } = fixture;
    const binding = await deliver();
    await settle(await instruct(binding, await actions.acceptance(binding)));
    expect(await remaining(binding)).toBe(0n);
    expect(relayerService.control.signed.map(({ operation }) => operation)).toEqual([
      'order_v2_approve_enrollment',
      'order_v2_fund_order',
      'order_v2_release_accepted',
    ]);
  });

  test('silence pays without any signature of a company', async () => {
    const { chain, deliver, instruct, settle } = fixture;
    const binding = await deliver();
    await chain.advance(3 * 86_400 + 60);
    await settle(await instruct(binding, { type: 'release_expired' }));
    expect(await remaining(binding)).toBe(0n);
  });

  test('a dispute wins against a signed payment that never arrived', async () => {
    const { actions, deliver, instruct, refresh, settle } = fixture;
    const [disputed, other] = [await deliver(), await deliver()];
    loseNextBroadcast();
    const payment = await instruct(disputed, await actions.acceptance(disputed));
    const dispute = await instruct(disputed, await actions.dispute(disputed));
    // The payment owns the nonce, so the dispute waits and the Oracle stops the payment first.
    expect(dispute).toMatchObject({ state: 'waiting' });
    expect(await isDisputed(disputed)).toBe(false);
    await settle(dispute);
    expect(await isDisputed(disputed)).toBe(true);
    expect(await remaining(disputed)).toBe(FINAL_PAYMENT);
    expect((await refresh(payment)).state).toBe('reverted');
    await settle(await instruct(other, await actions.acceptance(other)));
    expect(new Set(signedNonces()).size).toBe(signedNonces().length);
  });

  test('a payment that nobody wants makes room for other orders and pays nobody', async () => {
    const { actions, deliver, instruct, service, settle, store } = fixture;
    const [given, other] = [await deliver(), await deliver()];
    const action = await actions.acceptance(given);
    loseNextBroadcast();
    const lost = await instruct(given, action, 'given up');
    await service.withdraw(OWNER, 'given up', { binding: given, action });
    await settle(await instruct(other, await actions.acceptance(other)));
    expect(await remaining(given)).toBe(FINAL_PAYMENT);
    expect((await service.withdraw(OWNER, 'given up', { binding: given, action })).state).toBe(
      'reverted',
    );
    // Its hold has no more reason, so the owning service is asked to review it.
    const { leftoverHolds } = await service.orderState(OWNER, given);
    expect(leftoverHolds).toHaveLength(1);
    const resolve = await actions.resolve('unused');
    await settle(await instruct(given, { ...resolve, correction: leftoverHolds[0] }));
    expect(await store.isProtected(lost)).toBe(false);
    await settle(await instruct(given, await actions.acceptance(given)));
    expect(await remaining(given)).toBe(0n);
  });

  test('an unclear answer of the signer is never followed by a second signature', async () => {
    const { actions, deliver, instruct, refresh } = fixture;
    const [first, second] = [await deliver(), await deliver()];
    relayerService.control.loseAnswer = true;
    const unclear = await instruct(first, await actions.acceptance(first));
    relayerService.control.loseAnswer = false;
    expect(unclear).toMatchObject({ state: 'sending', transactionHash: null });
    await fixture.database.owner.query(
      `UPDATE order_v2_commands SET sending_started_at = NOW() - INTERVAL '1 day' WHERE command_id=$1`,
      [unclear.commandId],
    );
    expect(await refresh(unclear)).toMatchObject({
      state: 'sending',
      reason: expect.stringContaining('needs recovery'),
    });
    const signatures = signedNonces().length;
    const waiting = await instruct(second, await actions.acceptance(second));
    expect(waiting).toMatchObject({ state: 'waiting' });
    expect(signedNonces()).toHaveLength(signatures);
    // A dispute does not depend on the relayer. The Oracle holds the payment.
    const dispute = await instruct(second, await actions.dispute(second));
    await fixture.chain.finalize();
    await refresh(dispute);
    await fixture.chain.finalize();
    await refresh(dispute);
    expect((await fixture.chain.escrow.getTrade(second.orderKey)).openCorrections).toBe(1n);
    // The dispute itself waits for the recovery of the nonce.
    expect((await refresh(dispute)).state).toBe('waiting');
  });

  test('version 1 and version 2 cannot take a nonce from each other', async () => {
    const { actions, chain, database, deliver, instruct, relayer } = fixture;
    const binding = await deliver();
    const reservations = createPostgresGaslessNonceReservationStore(database.runtime);
    const v1 = (transactionNonce: number, name: string) => ({
      chainId: chain.deployment.chainId,
      signerAddress: chain.relayerWallet.address,
      transactionNonce,
      requestId: name,
      applicationRequestId: name,
      resourceType: 'settlement_handoff' as const,
      resourceId: name,
      operation: 'create_trade',
      intentHash: id(name),
    });
    // Version 1 cannot use a nonce that version 2 signed.
    await expect(reservations.reserve(v1((await relayer.nextNonce()) - 1, 'late'))).rejects.toThrow(
      'already reserved',
    );
    const reserved = await reservations.reserve(v1(await relayer.nextNonce(), 'earlier'));
    await reservations.beginSigning(reserved);
    const signatures = signedNonces().length;
    const payment = await instruct(binding, await actions.acceptance(binding));
    expect(payment).toMatchObject({
      state: 'waiting',
      reason: 'An earlier relayer transaction is unresolved',
    });
    expect(signedNonces()).toHaveLength(signatures);
  });

  test('a request that the relayer refuses does not stop other orders', async () => {
    const { actions, chain, deliver, instruct, operation, refresh, service, settle } = fixture;
    const binding = await deliver();
    // Too little time is left to sign and mine it, so nothing asks the relayer and no nonce is taken.
    const expiring = await service.fund(
      OWNER,
      operation(),
      await chain.signedRequest({ fundingExpiresAt: BigInt(await chain.now()) + 25n }),
    );
    expect(expiring.state).toBe('waiting');
    await refresh(expiring);
    const { rows } = await fixture.database.owner.query(
      `SELECT state, reason FROM order_v2_commands WHERE action='approve_enrollment'
       ORDER BY created_at DESC LIMIT 1`,
    );
    expect(rows).toEqual([
      { state: 'waiting', reason: 'The authorization of this instruction ends too soon' },
    ]);
    await settle(await instruct(binding, await actions.acceptance(binding)));
    expect(await remaining(binding)).toBe(0n);
  });

  test('a policy refusal of the relayer takes no nonce and does not stop other orders', async () => {
    const { actions, deliver, instruct, refresh, settle } = fixture;
    const [refused, other] = [await deliver(), await deliver()];
    const check = relayerService.transport.checkTransaction!;
    const policy = jest
      .spyOn(relayerService.transport, 'checkTransaction')
      .mockImplementation((request) =>
        check({
          ...request,
          policyContext: { ...request.policyContext, signBefore: '1' } as never,
        }),
      );
    const waiting = await instruct(refused, await actions.acceptance(refused));
    expect(waiting).toMatchObject({
      state: 'waiting',
      reason: 'The relayer policy refuses this instruction',
    });
    policy.mockRestore();
    await settle(await instruct(other, await actions.acceptance(other)));
    await settle(await refresh(waiting));
  });

  test('a funding that ends within the signing window is still signed and funded', async () => {
    const { chain, operation, relayer, service, settle } = fixture;
    // The contract can allow an approval that is shorter than the usual signing window.
    jest
      .spyOn(relayer, 'enrollmentExpiry')
      .mockImplementation(async () => BigInt(await chain.now()) + 120n);
    const fundingExpiresAt = BigInt(await chain.now()) + 200n;
    const request = await chain.signedRequest({ fundingExpiresAt });
    await settle(await service.fund(OWNER, operation(), request));
    for (const { policyContext } of relayerService.control.signed)
      expect(BigInt((policyContext as { signBefore: string }).signBefore)).toBeLessThanOrEqual(
        fundingExpiresAt,
      );
  });

  test('an attempt that stopped before it reached the signer starts again', async () => {
    const { actions, database, deliver, instruct, refresh, relayer, settle, store } = fixture;
    const binding = await deliver();
    // The process ended right after the claim, so the signer never saw anything.
    jest.spyOn(relayer, 'sign').mockRejectedValueOnce(new Error('stopped'));
    const stopped = await instruct(binding, await actions.acceptance(binding));
    expect(stopped.state).toBe('sending');
    expect((await store.byId(stopped.commandId))!.transactionHash).toBeNull();
    await database.owner.query(
      `UPDATE order_v2_commands SET sending_started_at = NOW() - INTERVAL '1 day' WHERE command_id=$1`,
      [stopped.commandId],
    );
    expect((await refresh(stopped)).state).toBe('waiting');
    await settle(stopped);
    expect(await remaining(binding)).toBe(0n);
  });

  test('the relayer signs only what its own policy can derive', async () => {
    const { actions, deliver, instruct, settle } = fixture;
    const { held, transport } = relayerService;
    const seen: ManagedSignerRequest[] = [];
    const original = transport.signTransaction;
    jest.spyOn(transport, 'signTransaction').mockImplementation((request) => {
      seen.push(request);
      return original(request);
    });
    const binding = await deliver();
    await settle(await instruct(binding, await actions.acceptance(binding)));
    const signed = seen[seen.length - 1]!;
    const count = signedNonces().length;
    // The same request, sent to the service as it runs in production.
    await expect(held.transport.signTransaction(signed)).rejects.toMatchObject({
      details: { signerStatus: 403 },
    });
    // A second signature for the same request, or for the same nonce under a new name.
    await expect(original(signed)).rejects.toMatchObject({ details: { signerStatus: 409 } });
    expect(signedNonces()).toHaveLength(count);
  });
});
