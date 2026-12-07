/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect } from 'chai';
import { ethers } from 'hardhat';
import { time } from '@nomicfoundation/hardhat-network-helpers';
import type { AgroasysEscrowHarness } from '../AgroasysEscrow';

export function registerTimeoutAndTreasuryGuardTests(
  getHarness: () => AgroasysEscrowHarness,
): void {
  let escrow!: AgroasysEscrowHarness['escrow'];
  let usdc!: AgroasysEscrowHarness['usdc'];
  let buyer!: AgroasysEscrowHarness['buyer'];
  let supplier!: AgroasysEscrowHarness['supplier'];
  let treasury!: AgroasysEscrowHarness['treasury'];
  let oracle!: AgroasysEscrowHarness['oracle'];
  let admin1!: AgroasysEscrowHarness['admin1'];
  let admin2!: AgroasysEscrowHarness['admin2'];
  let operator2!: AgroasysEscrowHarness['operator2'];
  let openDisputeAsBuyer!: AgroasysEscrowHarness['openDisputeAsBuyer'];
  let cancelLockedTradeAfterTimeoutAsBuyer!: AgroasysEscrowHarness['cancelLockedTradeAfterTimeoutAsBuyer'];
  let refundInTransitAfterTimeoutAsBuyer!: AgroasysEscrowHarness['refundInTransitAfterTimeoutAsBuyer'];
  let createDefaultTrade!: AgroasysEscrowHarness['createDefaultTrade'];
  let rotateTreasuryPayoutReceiver!: AgroasysEscrowHarness['rotateTreasuryPayoutReceiver'];

  describe('Timeout Escape Hatches', function () {
    beforeEach(function () {
      ({
        escrow,
        usdc,
        buyer,
        supplier,
        treasury,
        oracle,
        admin1,
        admin2,
        operator2,
        openDisputeAsBuyer,
        cancelLockedTradeAfterTimeoutAsBuyer,
        refundInTransitAfterTimeoutAsBuyer,
        createDefaultTrade,
        rotateTreasuryPayoutReceiver,
      } = getHarness());
    });
    it('Should allow buyer to cancel a LOCKED trade after LOCK_TIMEOUT', async function () {
      const { tradeId, totalAmount } = await createDefaultTrade(ethers.id('lock-timeout'));
      const buyerBalBefore = await usdc.balanceOf(buyer.address);

      const lockTimeout = await escrow.LOCK_TIMEOUT();
      await time.increase(lockTimeout + 1n);

      await expect(cancelLockedTradeAfterTimeoutAsBuyer(tradeId))
        .to.emit(escrow, 'TradeCancelledAfterLockTimeout')
        .withArgs(tradeId, buyer.address, totalAmount)
        .and.to.emit(escrow, 'BuyerRefundTransferred')
        .withArgs(tradeId, buyer.address, totalAmount, 4, admin1.address);

      expect(await escrow.claimableUsdc(buyer.address)).to.equal(0);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(0);
      expect(await usdc.balanceOf(buyer.address)).to.equal(buyerBalBefore + totalAmount);
      const trade = await escrow.trades(tradeId);
      expect(trade.status).to.equal(4); // CLOSED
    });

    it('Should allow buyer to refund only remaining principal after IN_TRANSIT timeout', async function () {
      const { tradeId, supplierSecondTranche } = await createDefaultTrade(
        ethers.id('in-transit-timeout'),
      );

      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      const buyerBalBefore = await usdc.balanceOf(buyer.address);

      const inTransitTimeout = await escrow.IN_TRANSIT_TIMEOUT();
      await time.increase(inTransitTimeout + 1n);

      await expect(refundInTransitAfterTimeoutAsBuyer(tradeId))
        .to.emit(escrow, 'InTransitTimeoutRefunded')
        .withArgs(tradeId, buyer.address, supplierSecondTranche)
        .and.to.emit(escrow, 'BuyerRefundTransferred')
        .withArgs(tradeId, buyer.address, supplierSecondTranche, 5, admin1.address);

      expect(await escrow.claimableUsdc(buyer.address)).to.equal(0);
      expect(await usdc.balanceOf(buyer.address)).to.equal(buyerBalBefore + supplierSecondTranche);
      const trade = await escrow.trades(tradeId);
      expect(trade.status).to.equal(4); // CLOSED
    });

    it('Should prevent buyer to cancel a LOCKED trade before LOCK_TIMEOUT', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('lock-timeout'));

      const lockTimeout = await escrow.LOCK_TIMEOUT();
      await time.increase(lockTimeout - 1n);

      await expect(cancelLockedTradeAfterTimeoutAsBuyer(tradeId)).to.be.revertedWithCustomError(
        escrow,
        'EscrowLockTimeoutNotElapsed',
      );
    });

    it('Should prevent buyer to refund only remaining principal before IN_TRANSIT timeout', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('in-transit-timeout'));

      await escrow.connect(oracle).releaseFundsStage1(tradeId);

      const inTransitTimeout = await escrow.IN_TRANSIT_TIMEOUT();
      await time.increase(inTransitTimeout - 1n);

      await expect(refundInTransitAfterTimeoutAsBuyer(tradeId)).to.be.revertedWithCustomError(
        escrow,
        'EscrowInTransitTimeoutNotElapsed',
      );
    });

    it('Should prevent a second LOCK timeout cancellation', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('lock-timeout-double'));

      const lockTimeout = await escrow.LOCK_TIMEOUT();
      await time.increase(lockTimeout + 1n);

      await cancelLockedTradeAfterTimeoutAsBuyer(tradeId);

      await expect(cancelLockedTradeAfterTimeoutAsBuyer(tradeId)).to.be.revertedWithCustomError(
        escrow,
        'EscrowStatusMustBeLOCKED',
      );
    });

    it('Should prevent a second IN_TRANSIT timeout refund', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('in-transit-timeout-double'));

      await escrow.connect(oracle).releaseFundsStage1(tradeId);

      const inTransitTimeout = await escrow.IN_TRANSIT_TIMEOUT();
      await time.increase(inTransitTimeout + 1n);

      await refundInTransitAfterTimeoutAsBuyer(tradeId);

      await expect(refundInTransitAfterTimeoutAsBuyer(tradeId)).to.be.revertedWithCustomError(
        escrow,
        'EscrowStatusMustBeINTRANSIT',
      );
    });
  });

  describe('Treasury Leakage Guards', function () {
    beforeEach(function () {
      ({
        escrow,
        usdc,
        buyer,
        supplier,
        treasury,
        oracle,
        admin1,
        admin2,
        operator2,
        openDisputeAsBuyer,
        cancelLockedTradeAfterTimeoutAsBuyer,
        refundInTransitAfterTimeoutAsBuyer,
        createDefaultTrade,
        rotateTreasuryPayoutReceiver,
      } = getHarness());
    });
    it('Should refund every protected component when Stage 1 never occurs', async function () {
      const { tradeId, totalAmount } = await createDefaultTrade(ethers.id('treasury-lock-timeout'));
      const treasuryBefore = await usdc.balanceOf(treasury.address);
      expect(await escrow.nonRefundableFeeAmount(tradeId)).to.equal(0);
      expect(await escrow.buyerRefundableAmount(tradeId)).to.equal(totalAmount);

      const lockTimeout = await escrow.LOCK_TIMEOUT();
      await time.increase(lockTimeout + 1n);
      await cancelLockedTradeAfterTimeoutAsBuyer(tradeId);

      expect(await usdc.balanceOf(treasury.address)).to.equal(treasuryBefore);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(0);
      expect(await escrow.claimableUsdc(buyer.address)).to.equal(0);
      expect(await escrow.buyerRefundableAmount(tradeId)).to.equal(0);
    });

    it('Should keep treasury at fees-only after IN_TRANSIT timeout refund', async function () {
      const { tradeId, logisticsAmount, platformFeesAmount } = await createDefaultTrade(
        ethers.id('treasury-in-transit-timeout'),
      );
      const treasuryBeforeBalance = await usdc.balanceOf(treasury.address);
      const treasuryBeforeClaimable = await escrow.claimableUsdc(treasury.address);

      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      const expectedTreasuryClaimable =
        treasuryBeforeClaimable + logisticsAmount + platformFeesAmount;
      expect(await usdc.balanceOf(treasury.address)).to.equal(treasuryBeforeBalance);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(expectedTreasuryClaimable);

      const inTransitTimeout = await escrow.IN_TRANSIT_TIMEOUT();
      await time.increase(inTransitTimeout + 1n);
      await refundInTransitAfterTimeoutAsBuyer(tradeId);

      expect(await usdc.balanceOf(treasury.address)).to.equal(treasuryBeforeBalance);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(expectedTreasuryClaimable);
    });

    it('Should keep treasury at fees-only after dispute REFUND', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('treasury-dispute-refund'));
      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      await escrow.connect(oracle).confirmInspectionAvailable(tradeId, 72 * 3600);
      await openDisputeAsBuyer(tradeId);

      const treasuryAfterStage1 = await escrow.claimableUsdc(treasury.address);

      await escrow.connect(admin1).proposeDisputeSolution(tradeId, 0);
      await escrow.connect(admin2).approveDisputeSolution(0);

      expect(await escrow.claimableUsdc(treasury.address)).to.equal(treasuryAfterStage1);
    });

    it('Should keep treasury at fees-only after dispute RESOLVE', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('treasury-dispute-resolve'));
      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      await escrow.connect(oracle).confirmInspectionAvailable(tradeId, 72 * 3600);
      await openDisputeAsBuyer(tradeId);

      const treasuryAfterStage1 = await escrow.claimableUsdc(treasury.address);

      await escrow.connect(admin1).proposeDisputeSolution(tradeId, 1);
      await escrow.connect(admin2).approveDisputeSolution(0);

      expect(await escrow.claimableUsdc(treasury.address)).to.equal(treasuryAfterStage1);
    });
  });

  describe('Automatic Payout Flow', function () {
    beforeEach(function () {
      ({
        escrow,
        usdc,
        buyer,
        supplier,
        treasury,
        oracle,
        admin1,
        admin2,
        operator2,
        openDisputeAsBuyer,
        cancelLockedTradeAfterTimeoutAsBuyer,
        refundInTransitAfterTimeoutAsBuyer,
        createDefaultTrade,
        rotateTreasuryPayoutReceiver,
      } = getHarness());
    });
    it('Should pay supplier directly and keep treasury claims isolated', async function () {
      const { tradeId, supplierFirstTranche, logisticsAmount, platformFeesAmount } =
        await createDefaultTrade(ethers.id('claim-isolation'));

      const supplierBefore = await usdc.balanceOf(supplier.address);
      await escrow.connect(oracle).releaseFundsStage1(tradeId);

      expect(await usdc.balanceOf(supplier.address)).to.equal(
        supplierBefore + supplierFirstTranche,
      );
      expect(await escrow.claimableUsdc(supplier.address)).to.equal(0);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(
        logisticsAmount + platformFeesAmount,
      );
      expect(await escrow.totalClaimableUsdc()).to.equal(logisticsAmount + platformFeesAmount);

      expect(await escrow.claimableUsdc(treasury.address)).to.equal(
        logisticsAmount + platformFeesAmount,
      );
      const treasuryClaimable = await escrow.claimableUsdc(treasury.address);
      const treasuryBefore = await usdc.balanceOf(treasury.address);
      await expect(
        escrow
          .connect(treasury)
          .claimTreasuryExact(
            ethers.id('claim-isolation'),
            treasuryClaimable,
            treasury.address,
            (await time.latest()) + 600,
          ),
      )
        .to.emit(escrow, 'TreasuryClaimed')
        .withArgs(treasury.address, treasury.address, treasuryClaimable, treasury.address);
      expect(await usdc.balanceOf(treasury.address)).to.equal(treasuryBefore + treasuryClaimable);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(0);
      expect(await escrow.totalClaimableUsdc()).to.equal(0);
    });

    it('Should prevent double buyer refund transfer', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('double-claim'));
      const buyerBefore = await usdc.balanceOf(buyer.address);
      await time.increase(7 * 24 * 3600 + 1);
      await cancelLockedTradeAfterTimeoutAsBuyer(tradeId);
      const buyerAfterRefund = await usdc.balanceOf(buyer.address);

      expect(buyerAfterRefund).to.be.gt(buyerBefore);
      await expect(cancelLockedTradeAfterTimeoutAsBuyer(tradeId)).to.be.revertedWithCustomError(
        escrow,
        'EscrowStatusMustBeLOCKED',
      );
      expect(await usdc.balanceOf(buyer.address)).to.equal(buyerAfterRefund);
      expect(await escrow.claimableUsdc(buyer.address)).to.equal(0);
    });
  });

  describe('Treasury Sweep', function () {
    beforeEach(function () {
      ({
        escrow,
        usdc,
        buyer,
        supplier,
        treasury,
        oracle,
        admin1,
        admin2,
        operator2,
        openDisputeAsBuyer,
        cancelLockedTradeAfterTimeoutAsBuyer,
        refundInTransitAfterTimeoutAsBuyer,
        createDefaultTrade,
        rotateTreasuryPayoutReceiver,
      } = getHarness());
    });
    it('collects the exact approved batch after additional settlement accruals', async function () {
      const first = await createDefaultTrade(ethers.id('exact-sweep-first-trade'));
      await escrow.connect(oracle).releaseFundsStage1(first.tradeId);
      await rotateTreasuryPayoutReceiver(operator2.address);
      const amount = first.logisticsAmount + first.platformFeesAmount;
      const batchReference = ethers.id('approved-treasury-batch');
      const deadline = (await time.latest()) + 600;

      const later = await createDefaultTrade(ethers.id('exact-sweep-later-trade'));
      await escrow.connect(oracle).releaseFundsStage1(later.tradeId);
      const laterAccrual = later.logisticsAmount + later.platformFeesAmount;
      const receiverBalance = await usdc.balanceOf(operator2.address);

      await expect(
        escrow
          .connect(treasury)
          .claimTreasuryExact(batchReference, amount, operator2.address, deadline),
      )
        .to.emit(escrow, 'TreasurySweepExecuted')
        .withArgs(batchReference)
        .and.to.emit(escrow, 'TreasuryClaimed')
        .withArgs(treasury.address, operator2.address, amount, treasury.address);
      expect(await usdc.balanceOf(operator2.address)).to.equal(receiverBalance + amount);
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(laterAccrual);
      expect(await escrow.totalClaimableUsdc()).to.equal(laterAccrual);

      await expect(
        escrow
          .connect(treasury)
          .claimTreasuryExact(batchReference, amount, operator2.address, deadline),
      ).to.be.revertedWithCustomError(escrow, 'EscrowTreasuryBatchAlreadyExecuted');
    });

    it('has no unbounded legacy selector', async function () {
      expect(escrow.interface.getFunction('claimTreasury', [])).to.equal(null);
      const selector = ethers.id('claimTreasury()').slice(0, 10);
      await expect(treasury.sendTransaction({ to: await escrow.getAddress(), data: selector })).to
        .be.reverted;
    });

    it('lets an administrator collect an exact batch with the same checks', async function () {
      const { tradeId, logisticsAmount, platformFeesAmount } = await createDefaultTrade(
        ethers.id('exact-sweep-admin-trade'),
      );
      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      await rotateTreasuryPayoutReceiver(operator2.address);
      const amount = logisticsAmount + platformFeesAmount;
      const batchReference = ethers.id('admin-collected-batch');
      const deadline = (await time.latest()) + 600;

      await expect(
        escrow.connect(admin1).claimTreasuryExact(batchReference, amount, admin1.address, deadline),
      ).to.be.revertedWithCustomError(escrow, 'EscrowInvalidTreasuryPayoutReceiver');
      await expect(
        escrow
          .connect(admin1)
          .claimTreasuryExact(batchReference, amount + 1n, operator2.address, deadline),
      ).to.be.revertedWithCustomError(escrow, 'EscrowInvalidTreasurySweepAmount');
      await expect(
        escrow
          .connect(admin1)
          .claimTreasuryExact(batchReference, amount, operator2.address, deadline),
      )
        .to.emit(escrow, 'TreasuryClaimed')
        .withArgs(treasury.address, operator2.address, amount, admin1.address);
      await expect(
        escrow.connect(treasury).claimTreasuryExact(batchReference, 1, operator2.address, deadline),
      ).to.be.revertedWithCustomError(escrow, 'EscrowTreasuryBatchAlreadyExecuted');
    });

    it('rejects a caller that is neither the treasury identity nor an administrator', async function () {
      await rotateTreasuryPayoutReceiver(operator2.address);
      const deadline = (await time.latest()) + 600;
      for (const signer of [buyer, operator2]) {
        await expect(
          escrow
            .connect(signer)
            .claimTreasuryExact(ethers.id('wrong-treasury-caller'), 1, operator2.address, deadline),
        ).to.be.revertedWithCustomError(escrow, 'EscrowOnlyTreasuryOrAdmin');
      }
    });

    it('rejects a stale receiver, expired approval and amounts above the eligible balance', async function () {
      const { tradeId, logisticsAmount, platformFeesAmount } = await createDefaultTrade();
      await escrow.connect(oracle).releaseFundsStage1(tradeId);
      const amount = logisticsAmount + platformFeesAmount;
      await rotateTreasuryPayoutReceiver(operator2.address);
      const reference = ethers.id('stale-sweep');
      const now = await time.latest();
      const claim = escrow.connect(treasury).claimTreasuryExact;
      await expect(
        claim(reference, amount, treasury.address, now + 600),
      ).to.be.revertedWithCustomError(escrow, 'EscrowInvalidTreasuryPayoutReceiver');
      await expect(claim(reference, amount, operator2.address, now)).to.be.revertedWithCustomError(
        escrow,
        'EscrowTreasurySweepExpired',
      );
      await expect(
        claim(reference, amount + 1n, operator2.address, now + 600),
      ).to.be.revertedWithCustomError(escrow, 'EscrowInvalidTreasurySweepAmount');
      await expect(claim(reference, 0, operator2.address, now + 600)).to.be.revertedWithCustomError(
        escrow,
        'EscrowInvalidTreasurySweepAmount',
      );
      expect(await escrow.treasurySweepExecuted(reference)).to.be.false;
      expect(await escrow.claimableUsdc(treasury.address)).to.equal(amount);
    });

    it('Should allow treasury sweep during global pause when claims are not paused', async function () {
      const { tradeId, logisticsAmount, platformFeesAmount } = await createDefaultTrade(
        ethers.id('treasury-sweep-global-pause'),
      );
      await escrow.connect(oracle).releaseFundsStage1(tradeId);

      await escrow.connect(admin1).pause();
      await expect(
        escrow
          .connect(treasury)
          .claimTreasuryExact(
            ethers.id('global-pause'),
            logisticsAmount + platformFeesAmount,
            treasury.address,
            (await time.latest()) + 600,
          ),
      )
        .to.emit(escrow, 'TreasuryClaimed')
        .withArgs(
          treasury.address,
          treasury.address,
          logisticsAmount + platformFeesAmount,
          treasury.address,
        );
    });

    it('Should block treasury sweep when claims are paused', async function () {
      const { tradeId } = await createDefaultTrade(ethers.id('treasury-sweep-claims-paused'));
      await escrow.connect(oracle).releaseFundsStage1(tradeId);

      await escrow.connect(admin1).pauseClaims();
      await expect(
        escrow
          .connect(treasury)
          .claimTreasuryExact(
            ethers.id('claims-paused'),
            1,
            treasury.address,
            (await time.latest()) + 600,
          ),
      ).to.be.revertedWithCustomError(escrow, 'EscrowClaimsPaused');
    });
  });
}
