// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev Late verification, cure, refund, corrections, silence and the long stop. All terms are synthetic.
contract OrderEscrowProtectionTest is OrderEscrowProtectionFixture {
    function testTimelyHandoverVerifiedLateStillPays() public {
        bytes32 key = _agree(false, 0, true, 0);
        vm.warp(policy.originHandoverBy + 2 days);
        _release(key, policy.originHandoverBy);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche);
    }

    function testLateHandoverNeedsNoticeAndTheSignedCure() public {
        bytes32 key = _agree(false, 0, true, 0);
        uint64 late = policy.originHandoverBy + 1 days;
        vm.warp(late);
        bytes4 refused = OrderEscrowLifecycle.InvalidOrderEvidence.selector;
        address oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(refused);
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), GRAMS, late);

        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        uint64 cureEnd = late + policy.cureSeconds;
        vm.warp(cureEnd + 1);
        vm.prank(oracle);
        vm.expectRevert(refused);
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), GRAMS, cureEnd + 1);
        _release(key, cureEnd);
        assertEq(uint8(escrow.getTrade(key).phase), uint8(OrderEscrowTypes.Phase.OriginReleased));
    }

    function testNoCureMeansALateHandoverNeverPays() public {
        policy.cureSeconds = 0;
        bytes32 key = _agree(false, 0, true, 0);
        vm.warp(policy.originHandoverBy + 1);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        address oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), GRAMS, uint64(vm.getBlockTimestamp())
        );
    }

    function testPerformanceCannotBeDatedInTheFutureOrOutOfOrder() public {
        bytes32 key = _agree(false, 0, false, 0);
        address oracle = escrow.ORACLE();
        bytes4 refused = OrderEscrowLifecycle.InvalidOrderEvidence.selector;
        vm.prank(oracle);
        vm.expectRevert(refused);
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), GRAMS, uint64(vm.getBlockTimestamp() + 1)
        );
        vm.warp(3 days);
        _release(key, 2 days);
        vm.startPrank(oracle);
        vm.expectRevert(refused);
        escrow.confirmDispatch(key, keccak256("dispatch"), 2 days - 1);
        vm.expectRevert(refused);
        escrow.confirmDispatch(key, keccak256("dispatch"), 3 days + 1);
        escrow.confirmDispatch(key, keccak256("dispatch"), 2 days + 1);
        vm.expectRevert(refused);
        escrow.openInspection(key, policy.destinationEvidenceHash, DELIVERY, keccak256("notice"), GRAMS, 2 days, true);
        vm.stopPrank();
    }

    // Supplier never performs.

    function testUnperformedOrderIsRefundedOnlyAfterNoticeAndCure() public {
        bytes32 key = _agree(false, 0, true, 0);
        address oracle = escrow.ORACLE();
        bytes32 evidence = keccak256("no handover recorded");
        bytes4 refused = OrderEscrowLifecycle.RefundNotAvailable.selector;
        vm.warp(policy.originHandoverBy + 30 days);
        vm.prank(oracle);
        vm.expectRevert(refused);
        escrow.refundUnperformed(key, evidence);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        vm.warp(vm.getBlockTimestamp() + policy.cureSeconds);
        vm.prank(oracle);
        vm.expectRevert(refused);
        escrow.refundUnperformed(key, evidence);
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.refundUnperformed(key, evidence);
        vm.startPrank(oracle);
        vm.expectRevert(refused);
        escrow.refundUnperformed(key, bytes32(0));
        escrow.refundUnperformed(key, evidence);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.refundUnperformed(key, evidence);
        vm.stopPrank();
        assertEq(token.balanceOf(agreement.buyer), 3 * TOTAL);
        _conserved();
    }

    function testRefundKeepsOnlyTheSignedFee() public {
        bytes32 key = _agree(false, 0, true, 5_000_000);
        vm.warp(policy.originHandoverBy + 1);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        vm.warp(vm.getBlockTimestamp() + policy.cureSeconds + 1);
        vm.prank(escrow.ORACLE());
        escrow.refundUnperformed(key, keccak256("no handover recorded"));
        assertEq(token.balanceOf(agreement.buyer), 3 * TOTAL - 5_000_000);
        assertEq(escrow.treasuryAccrued(), 5_000_000);
        _conserved();
    }

    function testRefundIsRefusedWithoutConsentAndWhenContestedOrPerformed() public {
        address oracle = escrow.ORACLE();
        bytes32 evidence = keccak256("no handover recorded");
        bytes32 unsignedRemedy = _agree(false, 0, false, 0);
        vm.warp(policy.originHandoverBy + 1);
        _notice(unsignedRemedy, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        vm.warp(vm.getBlockTimestamp() + policy.cureSeconds + 1);
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.RefundNotAvailable.selector);
        escrow.refundUnperformed(unsignedRemedy, evidence);

        vm.warp(1 days);
        bytes32 key = _agree(false, 0, true, 0);
        vm.warp(policy.originHandoverBy + 1);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        vm.warp(vm.getBlockTimestamp() + policy.cureSeconds + 1);
        vm.prank(agreement.supplier);
        escrow.protectDispute(key, keccak256("goods were ready, buyer's carrier did not come"));
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.OrderDisputed.selector);
        escrow.refundUnperformed(key, evidence);

        vm.warp(1 days);
        agreement.orderId = bytes32(uint256(77));
        token.mint(agreement.buyer, TOTAL);
        bytes32 performed = _agree(false, 0, true, 0);
        _release(performed, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.originHandoverBy + 60 days);
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.refundUnperformed(performed, evidence);
    }

    function testRefundTermCannotBeSignedWhereTheDeploymentForbidsIt() public {
        policy.allowsOriginRefund = true;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderSettlementPolicy.InvalidPolicy.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
    }

    // Governed allocation before the origin release.

    function testPreOriginResolutionFollowsTheSignedFeeTerm() public {
        bytes32 key = _agree(false, 0, false, 3_000_000);
        _settleRefused(key, 0, TOTAL - 3_000_000);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("wrong goods offered"));
        _settleRefused(key, 0, TOTAL);
        _settleRefused(key, agreement.firstTranche + agreement.finalTranche + 1, FEES - 3_000_000 - 1);
        _settle(key, 20_000_000, TOTAL - 3_000_000 - 20_000_000);
        assertEq(token.balanceOf(agreement.supplier), 20_000_000);
        assertEq(escrow.treasuryAccrued(), 3_000_000);
        assertEq(escrow.totalProtected(), 0);
        _conserved();
    }

    function testFuzz_ResolutionConservesFundsBeforeAndAfterOrigin(uint256 award, uint64 feesKept, bool released)
        public
    {
        feesKept = uint64(bound(feesKept, 0, FEES));
        bytes32 key = _agree(false, 0, false, feesKept);
        if (released) _release(key, uint64(vm.getBlockTimestamp()));
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("discrepancy"));
        uint256 available = released ? agreement.finalTranche : TOTAL - feesKept;
        award = bound(award, 0, agreement.finalTranche);
        _settleRefused(key, award, available - award + 1);
        _settle(key, award, available - award);
        assertEq(escrow.treasuryAccrued(), released ? FEES : feesKept);
        assertEq(escrow.totalProtected(), 0);
        _conserved();
    }

    // Silence.

    function testDeliveryStartsTheClockWithoutTheBuyerAndSilencePays() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds - 1);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        vm.warp(vm.getBlockTimestamp() + 1);
        _expire(key);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
        _conserved();
    }

    function testLateVerificationGivesTheBuyerTheFullPeriod() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        uint64 deliveredAt = policy.deliveryBy;
        vm.warp(policy.longStopAt + 1 days);
        _deliver(key, deliveredAt);
        assertEq(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp() + policy.inspectionSeconds);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds - 1);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        vm.warp(vm.getBlockTimestamp() + 1);
        _expire(key);
    }

    function testSilenceAfterALateDeliveryDoesNotPay() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.deliveryBy + 1);
        _deliver(key, uint64(vm.getBlockTimestamp()));
        assertFalse(escrow.getTrade(key).silenceCounts);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds + 1);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
    }

    function testDeliveryInsideTheCurePeriodKeepsTheSilenceTerm() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.deliveryBy + 1);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.Delivery);
        vm.warp(vm.getBlockTimestamp() + policy.cureSeconds);
        _deliver(key, uint64(vm.getBlockTimestamp()));
        assertTrue(escrow.getTrade(key).silenceCounts);
    }

    function testBuyerWhoCannotInspectStopsPaymentInTime() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds - 1);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("warehouse refused access"));
        vm.warp(vm.getBlockTimestamp() + 2);
        _expireRefused(key, OrderEscrowLifecycle.OrderDisputed.selector);
    }

    function testLateComplaintAloneCannotStopAnEarnedPayment() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds);
        vm.prank(agreement.buyer);
        vm.expectRevert(OrderEscrowLifecycle.InspectionPeriodEnded.selector);
        escrow.protectDispute(key, keccak256("late complaint"));
        _expire(key);
    }

    function testATimelyIssueThatIsRecordedLateStillOpensADispute() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds + 1 days);
        // The issue was raised in time and only its record on chain is late.
        _hold(key, CORRECTION, escrow.getTrade(key).inspectionEndsAt - 1);
        _expireRefused(key, OrderEscrowLifecycle.OrderUnderReview.selector);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("the corrected weight is short"));
        _settle(key, 30_000_000, 10_000_000);
        _conserved();
    }

    function testAFinalizedPaymentCannotBeHeldOrDisputed() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds);
        _expire(key);
        address oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.holdForCorrection(key, CORRECTION, uint64(vm.getBlockTimestamp()));
        vm.prank(agreement.buyer);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.protectDispute(key, keccak256("late correction"));
        _settleRefused(key, 0, 0);
        _conserved();
    }

    // Corrections.

    function testHarmlessCorrectionKeepsTheTimeLeftAndTheSignedAcceptance() public {
        bytes32 key = _inspecting(true, 2 days);
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 2 days);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        (bytes memory buyerSig,) = signed(escrow.acceptanceDigest(key, expiresAt));
        _hold(key);
        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowLifecycle.OrderUnderReview.selector);
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _resolve(key, bytes32(0));
        // The buyer could not accept during the review, so that day is given back.
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt + 1 days);
        assertTrue(escrow.getTrade(key).silenceCounts);
        vm.prank(relayer);
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        _conserved();
    }

    function testMaterialCorrectionVoidsTheEarlierAcceptance() public {
        bytes32 key = _inspecting(true, 0);
        uint64 openedAt = escrow.getTrade(key).inspectionOpenedAt;
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 30 days);
        (bytes memory earlier,) = signed(escrow.acceptanceDigest(key, expiresAt));
        _hold(key);
        _resolve(key, keccak256("corrected delivery"));
        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterAcceptance(key, expiresAt, earlier);
        // No reinspection period was signed, so silence no longer counts.
        vm.warp(vm.getBlockTimestamp() + 20 days);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        assertEq(escrow.getTrade(key).inspectionOpenedAt, openedAt);
        (bytes memory renewed,) = signed(escrow.acceptanceDigest(key, expiresAt));
        vm.prank(relayer);
        escrow.releaseAfterAcceptance(key, expiresAt, renewed);
        _conserved();
    }

    function testSignedReinspectionPeriodNeverShortensTheFirstOne() public {
        bytes32 key = _inspecting(true, 1 days);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        _hold(key);
        _resolve(key, keccak256("corrected delivery"));
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
        vm.warp(endsAt);
        bytes32 second = keccak256("second correction");
        vm.startPrank(escrow.ORACLE());
        escrow.holdForCorrection(key, second, endsAt - 1);
        escrow.resolveCorrection(key, second, REVIEW, keccak256("second corrected delivery"), GRAMS, endsAt - 72 hours);
        vm.stopPrank();
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        vm.warp(endsAt + 1 days);
        _expire(key);
    }

    function testReviewMustNameTheHeldCorrectionAndStillCoverTheOrder() public {
        bytes32 key = _inspecting(true, 1 days);
        uint64 deliveredAt = escrow.getTrade(key).inspectionOpenedAt;
        _hold(key);
        bytes32 corrected = keccak256("corrected delivery");
        bytes4 refused = OrderEscrowLifecycle.InvalidOrderEvidence.selector;
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, keccak256("another correction"), REVIEW, bytes32(0), GRAMS, 0);
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, CORRECTION, bytes32(0), bytes32(0), GRAMS, 0);
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, corrected, GRAMS - 1, deliveredAt);
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, DELIVERY, GRAMS, deliveredAt);
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, corrected, GRAMS, 0);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, corrected, GRAMS, deliveredAt);
        vm.expectRevert(refused);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, corrected, GRAMS, deliveredAt);
        // A finished review is final. A new problem needs its own correction.
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.holdForCorrection(key, CORRECTION, uint64(vm.getBlockTimestamp()));
        vm.stopPrank();
    }

    function testOnlyTheOracleHoldsAndAHoldWorksOnAPausedOrder() public {
        bytes32 key = _inspecting(true, 0);
        vm.prank(agreement.buyer);
        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.holdForCorrection(key, CORRECTION, uint64(vm.getBlockTimestamp()));
        vm.prank(escrow.ADMIN_ONE());
        escrow.pauseTrade(uint256(key));
        _hold(key);
        assertEq(escrow.getTrade(key).openCorrections, 1);
        assertEq(escrow.getTrade(key).remaining, agreement.finalTranche);
    }

    // Long stop.

    function testLongStopOpensGovernedResolutionButNotOverAnEarnedPayment() public {
        bytes32 silent = _inspecting(false, 0);
        vm.warp(policy.longStopAt);
        _settleRefused(silent, 0, agreement.finalTranche);
        vm.warp(policy.longStopAt + 1);
        _settle(silent, agreement.finalTranche, 0);

        vm.warp(1 days);
        token.mint(agreement.buyer, TOTAL);
        bytes32 earned = _inspecting(true, 0);
        vm.warp(policy.longStopAt + 1);
        _settleRefused(earned, 0, agreement.finalTranche);
        _expire(earned);
    }

    function testAcceptanceAfterTheLongStopStillPays() public {
        bytes32 key = _inspecting(false, 0);
        vm.warp(policy.longStopAt + 5 days);
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        (bytes memory buyerSig,) = signed(escrow.acceptanceDigest(key, expiresAt));
        vm.prank(escrow.RELAYER());
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        _conserved();
    }

    function testAHeldCorrectionCannotStrandFundsPastTheLongStop() public {
        bytes32 key = _inspecting(true, 0);
        _hold(key);
        escrow.stopOracleForTesting();
        vm.warp(policy.longStopAt + 1);
        _settle(key, 25_000_000, 15_000_000);
        _conserved();
    }

    function testAChangedOrderMakesAnEarlierApprovalStale() public {
        bytes32 key = _inspecting(false, 0);
        vm.prank(agreement.supplier);
        escrow.protectDispute(key, keccak256("buyer refuses without reason"));
        vm.prank(escrow.ADMIN_ONE());
        uint256 id = escrow.proposeResolution(key, 40_000_000, 0, keccak256("award"));
        _hold(key);
        address admin = escrow.ADMIN_TWO();
        vm.prank(admin);
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(id);
        _settle(key, 10_000_000, 30_000_000);
        _conserved();
    }

    function testRefundTermsCannotKeepMoreThanTheFundedFees() public {
        policy.feesKeptBeforeOrigin = uint64(FEES + 1);
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingTerms.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
    }

    function testSupplierCanProtectThroughTheRelayer() public {
        bytes32 key = _inspecting(false, 0);
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        bytes32 evidence = keccak256("buyer refuses without reason");
        (, bytes memory supplierSig) = signed(escrow.disputeDigest(key, evidence, expiresAt));
        vm.prank(escrow.RELAYER());
        vm.expectEmit(address(escrow));
        emit OrderEscrowTypes.DisputeProtected(key, agreement.supplier, evidence);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, supplierSig);
    }
}
