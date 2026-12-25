import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import {
  buildOrderAcceptanceTypedDataV2,
  buildOrderDisputeTypedDataV2,
  encodeOrderInstructionV2,
  orderActionKeyV2,
  parseOrderFundingBindingV2,
  parseOrderOracleInstructionV2,
  parseOrderRelayInstructionV2,
  verifyOrderInstructionReceiptV2,
  type OrderInstructionV2,
  type OrderOracleActionV2,
  type OrderRelayActionV2,
} from '@agroasys/sdk';
import { deployOrderEscrow, fundingBinding, fundOrder } from './helpers/orderEscrowV2';

const GRAMS = '2000000000';
const word = (text: string) => ethers.id(text);

describe('OrderEscrowV2 instructions', () => {
  async function remedies() {
    return deployOrderEscrow(true);
  }
  type Local = Awaited<ReturnType<typeof remedies>>;
  type Funded = Awaited<ReturnType<typeof fundOrder>>;

  const session = (local: Local, order: Funded) => {
    const binding = fundingBinding(local, order);
    const send = async (sender: Local['oracle'], instruction: OrderInstructionV2) => {
      const transaction = await sender.sendTransaction({
        to: binding.escrowAddress,
        data: encodeOrderInstructionV2(instruction),
      });
      const receipt = (await transaction.wait())!;
      const mined = (await ethers.provider.getTransaction(transaction.hash))!;
      const evidence = verifyOrderInstructionReceiptV2(instruction, mined, receipt);
      expect(evidence, instruction.action.type).to.include({ transactionHash: receipt.hash });
      return { instruction, mined, receipt };
    };
    return {
      binding,
      oracle: (action: OrderOracleActionV2) =>
        send(local.oracle, parseOrderOracleInstructionV2({ binding, action })),
      relay: (action: OrderRelayActionV2) =>
        send(local.relayer, parseOrderRelayInstructionV2({ binding, action })),
    };
  };
  const deliver = async ({ oracle }: ReturnType<typeof session>) => {
    const at = String(await time.latest());
    await oracle({
      type: 'release_origin',
      evidence: word('custody'),
      netGrams: GRAMS,
      handedOverAt: at,
    });
    await oracle({ type: 'confirm_dispatch', evidence: word('departed'), dispatchedAt: at });
    await oracle({
      type: 'open_inspection',
      evidence: word('delivered'),
      notice: word('notice'),
      netGrams: GRAMS,
      deliveredAt: at,
      silenceAgreed: true,
    });
    return at;
  };

  it('matches the contract for delivery, two corrections and signed acceptance', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local);
    const steps = session(local, order);
    const deliveredAt = await deliver(steps);
    const review = { review: word('review'), netGrams: GRAMS, deliveredAt };
    const raisedAt = deliveredAt;
    await steps.oracle({ type: 'hold_correction', correction: word('first'), raisedAt });
    await steps.oracle({ type: 'hold_correction', correction: word('second'), raisedAt });
    await steps.oracle({
      ...review,
      type: 'resolve_correction',
      correction: word('first'),
      correctedDelivery: ethers.ZeroHash,
    });
    await steps.oracle({
      ...review,
      type: 'resolve_correction',
      correction: word('second'),
      correctedDelivery: word('corrected'),
    });

    const trade = await local.escrow.getTrade(order.orderKey);
    const expiresAt = BigInt(await time.latest()) + 600n;
    const { domain, types, value } = buildOrderAcceptanceTypedDataV2(local.deployment, {
      orderKey: order.orderKey,
      fundedAgreement: order.digest,
      deliveryEvidence: word('corrected'),
      inspectionOpenedAt: trade.inspectionOpenedAt,
      expiresAt,
    });
    await steps.relay({
      type: 'release_accepted',
      deliveryEvidence: word('corrected'),
      expiresAt: String(expiresAt),
      signature: await local.buyer.signTypedData(domain, types, value),
    });
  });

  it('matches the contract for payment after the signed inspection period', async () => {
    const local = await loadFixture(remedies);
    const steps = session(
      local,
      await fundOrder(local, 'silent', { allowsDeemedAcceptance: true }),
    );
    await deliver(steps);
    await time.increase(3 * 86_400);
    await steps.relay({ type: 'release_expired' });
  });

  it('matches the contract for a total loss under a signed delivery term', async () => {
    const local = await loadFixture(remedies);
    const steps = session(
      local,
      await fundOrder(local, 'lost', {
        allowsDeemedAcceptance: true,
        deliveryTerm: 3n,
        lossReviewSeconds: 2n * 86_400n,
        lossEvidenceHash: word('loss requirements'),
      }),
    );
    const at = String(await time.latest());
    // This weight is outside the recorded range, so only the signed delivery evidence can pay.
    await steps.oracle({
      type: 'release_origin',
      evidence: word('delivered'),
      netGrams: '1',
      handedOverAt: at,
    });
    await steps.oracle({
      type: 'open_loss_review',
      evidence: word('loss certificate'),
      notice: word('notice'),
      lostAt: at,
      silenceAgreed: true,
    });
    await time.increase(2 * 86_400);
    await steps.relay({ type: 'release_expired' });
  });

  it('reads a delivery term only when it is complete', async () => {
    const local = await loadFixture(remedies);
    const { policy: earlier } = fundingBinding(local, await fundOrder(local, 'earlier'));
    expect(earlier).to.not.have.property('deliveryTerm');
    const binding = fundingBinding(
      local,
      await fundOrder(local, 'named', {
        deliveryTerm: 1n,
        lossReviewSeconds: 0n,
        lossEvidenceHash: ethers.ZeroHash,
      }),
    );
    expect(binding.policy).to.include({ deliveryTerm: '1', lossReviewSeconds: '0' });
    for (const change of [
      { deliveryTerm: '0' },
      { deliveryTerm: '5' },
      { deliveryTerm: '2' },
      { lossReviewSeconds: '86400' },
      { lossEvidenceHash: word('loss') },
      { lossEvidenceHash: undefined },
      { deliveryTerm: undefined },
    ])
      expect(() =>
        parseOrderFundingBindingV2({ ...binding, policy: { ...binding.policy, ...change } }),
      ).to.throw();
  });

  it('matches the contract for notice, refund and a relayed dispute', async () => {
    const local = await loadFixture(remedies);
    const order = await fundOrder(local, 'unperformed', {
      allowsOriginRefund: true,
      feesKeptBeforeOrigin: 4_000_000n,
    });
    const steps = session(local, order);
    await time.increaseTo(order.policy.originHandoverBy + 1n);
    await steps.oracle({
      type: 'record_notice',
      milestone: 'origin_custody',
      notice: word('late'),
    });
    await time.increase(order.policy.cureSeconds + 1n);
    await steps.oracle({ type: 'refund_unperformed', evidence: word('no handover') });

    const disputed = await fundOrder(local, 'disputed');
    const expiresAt = BigInt(await time.latest()) + 600n;
    const { domain, types, value } = buildOrderDisputeTypedDataV2(local.deployment, {
      orderKey: disputed.orderKey,
      fundedAgreement: disputed.digest,
      evidence: word('claim'),
      expiresAt,
    });
    await session(local, disputed).relay({
      type: 'protect_dispute',
      evidence: word('claim'),
      expiresAt: String(expiresAt),
      signature: await local.buyer.signTypedData(domain, types, value),
    });
  });

  it('rejects a transaction that differs in an argument the event leaves out', async () => {
    const local = await loadFixture(remedies);
    const steps = session(local, await fundOrder(local));
    const { mined, receipt, instruction } = await steps.oracle({
      type: 'release_origin',
      evidence: word('custody'),
      netGrams: GRAMS,
      handedOverAt: String(await time.latest()),
    });
    const check = (action: object, transaction = mined) =>
      verifyOrderInstructionReceiptV2(
        parseOrderOracleInstructionV2({
          binding: steps.binding,
          action: { ...instruction.action, ...action },
        }),
        transaction,
        receipt,
      );
    expect(check({})).to.not.equal(null);
    expect(check({ netGrams: '1999999999' })).to.equal(null);
    const elsewhere = { ...mined.toJSON(), chainId: 1n, value: 0n, data: mined.data } as unknown;
    expect(check({}, elsewhere as typeof mined)).to.equal(null);
  });

  it('gives every correction and milestone its own identity', async () => {
    const local = await loadFixture(remedies);
    const { binding } = session(local, await fundOrder(local));
    const key = (action: OrderOracleActionV2, given = binding) =>
      orderActionKeyV2({ binding: given, action });
    const hold = (name: string): OrderOracleActionV2 => ({
      type: 'hold_correction',
      correction: word(name),
      raisedAt: '1',
    });
    const notice = (milestone: 'dispatch' | 'delivery'): OrderOracleActionV2 => ({
      type: 'record_notice',
      milestone,
      notice: word('late'),
    });
    const keys = [
      key(hold('first')),
      key(hold('second')),
      key(notice('dispatch')),
      key(notice('delivery')),
      key(hold('first'), { ...binding, escrowAddress: binding.tokenAddress }),
    ];
    expect(new Set(keys).size).to.equal(keys.length);
    // The Oracle stores this key together with a request id in 255 characters.
    expect(Math.max(...keys.map((value) => value.length))).to.be.lessThan(110);
  });

  it('refuses a binding that does not reproduce the signed agreement', async () => {
    const local = await loadFixture(remedies);
    const { binding } = session(local, await fundOrder(local));
    const refused: [object, string][] = [
      [{ revision: '2' }, 'signed agreement digest'],
      [{ buyerAddress: binding.supplierAddress }, 'signed agreement digest'],
      [{ escrowAddress: binding.tokenAddress }, 'signed agreement digest'],
      [{ chainId: '1' }, 'signed agreement digest'],
      [{ logisticsAmount: '5000000', platformFeesAmount: '8000000' }, 'signed agreement digest'],
      [{ totalAmount: '112500001' }, 'amount total'],
      [{ policy: { ...binding.policy, allowsDeemedAcceptance: true } }, 'policy hash'],
      [{ policy: { ...binding.policy, inspectionSeconds: '60' } }, 'policy hash'],
      [{ scopeVersion: 'agroasys.funded-settlement-binding.v1' }, 'version'],
      [{ tradeId: '1' }, 'funding binding'],
      [{ orderKey: ethers.ZeroHash }, 'orderKey'],
    ];
    for (const [change, reason] of refused)
      expect(() => parseOrderFundingBindingV2({ ...binding, ...change })).to.throw(reason);

    const action = { type: 'confirm_dispatch', evidence: word('departed'), dispatchedAt: '1' };
    const actions: [object, string][] = [
      [{ ...action, dispatchedAt: 1 }, 'dispatchedAt'],
      [{ ...action, dispatchedAt: '18446744073709551616' }, 'dispatchedAt'],
      [{ ...action, evidence: ethers.ZeroHash }, 'evidence'],
      [{ ...action, extra: true }, 'confirm_dispatch action'],
      [{ type: 'release_expired' }, 'action'],
      [{ type: 'constructor' }, 'action'],
    ];
    for (const [given, reason] of actions)
      expect(() => parseOrderOracleInstructionV2({ binding, action: given })).to.throw(reason);
    // The Oracle cannot be asked for a relayer call, and the relayer cannot be asked for an Oracle call.
    expect(() => parseOrderRelayInstructionV2({ binding, action })).to.throw('action');
  });
});
