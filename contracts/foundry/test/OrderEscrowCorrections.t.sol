// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev What a correction says decides its conditions and the buyer's time: goods that arrived, or a loss.
contract OrderEscrowCorrectionsTest is OrderEscrowProtectionFixture {
    uint32 private constant INSPECTION = 3 days;
    uint32 private constant AGAIN = 1 days;
    uint32 private constant LOSS_REVIEW = 5 days;
    bytes4 private constant INVALID = OrderEscrowTypes.InvalidOrderEvidence.selector;
    uint256 private step;
    uint64 private handedOverAt;

    function _handedOver(uint32 again) private returns (bytes32 key) {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = true;
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, limits);
        policy.allowsDeemedAcceptance = true;
        policy.inspectionSeconds = INSPECTION;
        policy.reinspectionSeconds = again;
        policy.deliveryTerm = 3;
        policy.lossReviewSeconds = LOSS_REVIEW;
        policy.lossEvidenceHash = keccak256("loss requirements");
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        key = fundOrder();
        handedOverAt = uint64(vm.getBlockTimestamp());
        vm.warp(handedOverAt + 1 hours);
        _release(key, handedOverAt);
    }

    function _reviewingLoss(uint32 again) private returns (bytes32 key) {
        key = _handedOver(again);
        vm.prank(escrow.ORACLE());
        escrow.openLossReview(key, policy.lossEvidenceHash, keccak256("loss"), REVIEW, handedOverAt, true);
    }

    function _dispatch(bytes32 key, uint64 at) private {
        vm.prank(escrow.ORACLE());
        escrow.confirmDispatch(key, keccak256("dispatch"), at);
    }

    /// Holds and resolves one correction that was raised now.
    function _correct(bytes32 key, OrderEscrowTypes.Replacement memory replacement) private {
        bytes32 correction = keccak256(abi.encode("correction", ++step));
        _hold(key, correction, uint64(vm.getBlockTimestamp()));
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, correction, REVIEW, replacement);
    }

    function _refused(bytes32 key, OrderEscrowTypes.Replacement memory replacement) private {
        address oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(INVALID);
        escrow.resolveCorrection(key, CORRECTION, REVIEW, replacement);
    }

    function _endsAt(bytes32 key) private view returns (uint256) {
        return escrow.getTrade(key).inspectionEndsAt;
    }

    /// The buyer keeps the last second, and only then does silence pay.
    function _paysOnlyAt(bytes32 key, uint256 endsAt) private {
        assertEq(_endsAt(key), endsAt);
        vm.warp(endsAt - 1);
        _expireRefused(key, OrderEscrowTypes.InvalidAcceptance.selector);
        uint256 snapshot = vm.snapshotState();
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("challenge in the last second"));
        assertEq(escrow.getTrade(key).remaining, agreement.finalTranche);
        vm.revertToState(snapshot);
        vm.warp(endsAt);
        _expire(key);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
    }

    function testACorrectedArrivalNeedsTheDepartureAndNeverPrecedesIt() public {
        bytes32 key = _reviewingLoss(AGAIN);
        uint64 left = handedOverAt + 10 minutes;
        _hold(key);
        // Without a departure even an arrival after the handover proves nothing.
        _refused(key, _arrival(keccak256("arrival"), 0, handedOverAt - 1));
        _refused(key, _arrival(keccak256("arrival"), 0, handedOverAt));
        _refused(key, _arrival(keccak256("arrival"), 0, left));
        _dispatch(key, left);
        _refused(key, _arrival(keccak256("arrival"), 0, handedOverAt - 1));
        _refused(key, _arrival(keccak256("arrival"), 0, left - 1));
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, CORRECTION, REVIEW, _arrival(keccak256("arrival"), 0, left));
        assertEq(escrow.getTrade(key).deliveryEvidence, keccak256("arrival"));
    }

    function testACorrectedLossNeverPrecedesTheHandover() public {
        bytes32 key = _reviewingLoss(AGAIN);
        _hold(key);
        _refused(key, _loss(keccak256("revised loss"), handedOverAt - 1));
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, CORRECTION, REVIEW, _loss(keccak256("revised loss"), handedOverAt));
    }

    function testTheDepartureOfFoundGoodsIsRecordedOnceAndOnlyDuringALossReview() public {
        bytes32 key = _reviewingLoss(AGAIN);
        _hold(key);
        address oracle = escrow.ORACLE();
        vm.startPrank(oracle);
        vm.expectRevert(INVALID);
        escrow.confirmDispatch(key, keccak256("dispatch"), handedOverAt - 1);
        vm.expectRevert(INVALID);
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp() + 1));
        escrow.confirmDispatch(key, keccak256("dispatch"), handedOverAt);
        vm.expectRevert(INVALID);
        escrow.confirmDispatch(key, keccak256("dispatch"), handedOverAt);
        vm.stopPrank();
        assertEq(escrow.totalProtected(), agreement.finalTranche);

        bytes32 disputed = _reviewingLoss(AGAIN);
        vm.prank(agreement.buyer);
        escrow.protectDispute(disputed, keccak256("claim"));
        oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowTypes.OrderDisputed.selector);
        escrow.confirmDispatch(disputed, keccak256("dispatch"), handedOverAt);
    }

    function testRevisedLossDocumentsGetTheWholeSignedLossReview() public {
        bytes32 key = _reviewingLoss(AGAIN);
        vm.warp(_endsAt(key) - 60);
        _correct(key, _loss(keccak256("revised loss"), handedOverAt));
        _paysOnlyAt(key, vm.getBlockTimestamp() + LOSS_REVIEW);
    }

    function testFoundGoodsGetTheWholeInspectionAndALaterCorrectionTheReinspection() public {
        bytes32 key = _reviewingLoss(AGAIN);
        vm.warp(_endsAt(key) - 60);
        _dispatch(key, handedOverAt);
        _correct(key, _arrival(keccak256("arrival"), 0, handedOverAt));
        uint256 endsAt = vm.getBlockTimestamp() + INSPECTION;
        assertEq(_endsAt(key), endsAt);
        // Early in the inspection a correction takes no time away.
        _correct(key, _arrival(keccak256("same day"), 0, handedOverAt));
        assertEq(_endsAt(key), endsAt);
        vm.warp(endsAt - 60);
        _correct(key, _arrival(keccak256("last minute"), 0, handedOverAt));
        _paysOnlyAt(key, vm.getBlockTimestamp() + AGAIN);
    }

    function testEveryChangeBetweenLossAndArrivalStartsItsOwnPeriod() public {
        bytes32 key = _handedOver(AGAIN);
        _dispatch(key, handedOverAt);
        vm.prank(escrow.ORACLE());
        escrow.openInspection(key, policy.destinationEvidenceHash, DELIVERY, REVIEW, 0, handedOverAt, true);
        vm.warp(_endsAt(key) - 60);
        _correct(key, _loss(keccak256("loss after all"), handedOverAt));
        assertEq(_endsAt(key), vm.getBlockTimestamp() + LOSS_REVIEW);
        vm.warp(_endsAt(key) - 60);
        _correct(key, _arrival(keccak256("found again"), 0, handedOverAt));
        assertEq(_endsAt(key), vm.getBlockTimestamp() + INSPECTION);
        vm.warp(_endsAt(key) - 60);
        _correct(key, _loss(keccak256("lost again"), handedOverAt));
        _paysOnlyAt(key, vm.getBlockTimestamp() + LOSS_REVIEW);
    }

    function testWithoutASignedReinspectionSilenceEndsButTheBuyerKeepsTheWholePeriod() public {
        for (uint256 found; found < 2; ++found) {
            bytes32 key = _reviewingLoss(0);
            vm.warp(_endsAt(key) - 60);
            if (found == 1) _dispatch(key, handedOverAt);
            _correct(
                key,
                found == 1
                    ? _arrival(keccak256("arrival"), 0, handedOverAt)
                    : _loss(keccak256("revised loss"), handedOverAt)
            );
            assertEq(_endsAt(key), vm.getBlockTimestamp() + (found == 1 ? INSPECTION : LOSS_REVIEW));
            assertFalse(escrow.getTrade(key).silenceCounts);
            vm.warp(_endsAt(key) + 30 days);
            _expireRefused(key, OrderEscrowTypes.InvalidAcceptance.selector);
            vm.prank(agreement.buyer);
            escrow.protectDispute(key, keccak256("challenge"));
            vm.warp(1 days);
        }
    }

    function testALateReplacementEndsSilenceAndKeepsThePeriod() public {
        bytes32 key = _reviewingLoss(AGAIN);
        vm.warp(policy.deliveryBy + 1);
        // The first review ran out long ago, so only an issue from inside it can still replace its evidence.
        _hold(key, CORRECTION, handedOverAt);
        _dispatch(key, handedOverAt);
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(
            key, CORRECTION, REVIEW, _arrival(keccak256("late"), 0, uint64(vm.getBlockTimestamp()))
        );
        assertFalse(escrow.getTrade(key).silenceCounts);
        assertEq(_endsAt(key), vm.getBlockTimestamp() + INSPECTION);
    }

    function testAReplacementIsExactlyOneKindWithItsOwnRequirementsAndNotice() public {
        bytes32 key = _reviewingLoss(AGAIN);
        _dispatch(key, handedOverAt);
        _hold(key);
        OrderEscrowTypes.Replacement memory change = _loss(keccak256("revised loss"), handedOverAt);
        change.signedRequirements = policy.destinationEvidenceHash;
        _refused(key, change);
        change = _arrival(keccak256("arrival"), 0, handedOverAt);
        change.signedRequirements = policy.lossEvidenceHash;
        _refused(key, change);
        change = _loss(keccak256("revised loss"), handedOverAt);
        change.notice = bytes32(0);
        _refused(key, change);
        change = _arrival(keccak256("arrival"), 0, handedOverAt);
        change.notice = bytes32(0);
        _refused(key, change);
        change = _loss(bytes32(0), handedOverAt);
        _refused(key, change);
        // Lost goods have no weight at destination.
        change = _loss(keccak256("revised loss"), handedOverAt);
        change.verifiedNetGrams = 1;
        _refused(key, change);
        // Evidence that did not change carries nothing else.
        change = _loss(keccak256("revised loss"), handedOverAt);
        change.kind = OrderEscrowTypes.ReplacementKind.Unchanged;
        _refused(key, change);
        change = _unchanged();
        change.happenedAt = handedOverAt;
        _refused(key, change);
        assertEq(escrow.getTrade(key).openCorrections, 1);
    }

    function testALossNeedsTheSignedRemedyAlsoInACorrection() public {
        bytes32 key = _inspecting(true, AGAIN);
        _hold(key);
        _refused(key, _loss(keccak256("loss"), uint64(vm.getBlockTimestamp())));
    }

    function testAnEarnedPaymentStaysEarnedWhateverTheCorrectionSays() public {
        bytes32 key = _reviewingLoss(AGAIN);
        uint256 endsAt = _endsAt(key);
        vm.warp(endsAt);
        _correct(key, _loss(keccak256("revised after the end"), handedOverAt));
        assertEq(_endsAt(key), endsAt);
        _expire(key);
    }

    /// Two reports are open. The one from after the loss review cannot shorten the time that the other one gives.
    function testALateReportLeavesFoundGoodsTheirWholeInspection() public {
        bytes32 key = _reviewingLoss(AGAIN);
        uint256 ends = _endsAt(key);
        vm.warp(ends + 50);
        _hold(key, "late", uint64(ends + 50));
        vm.warp(ends + 100);
        _hold(key, "timely", uint64(ends - 10));
        _dispatch(key, handedOverAt);
        vm.startPrank(escrow.ORACLE());
        escrow.resolveCorrection(key, "late", REVIEW, _arrival(keccak256("found"), 0, handedOverAt));
        escrow.resolveCorrection(key, "timely", REVIEW, _arrival(keccak256("found, corrected"), 0, handedOverAt));
        vm.stopPrank();
        assertEq(_endsAt(key), vm.getBlockTimestamp() + INSPECTION);
    }
}
