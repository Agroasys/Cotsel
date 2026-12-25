// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev A review can stop a payment. It cannot change who earned it, and no approval outlives its evidence.
contract OrderEscrowEntitlementTest is OrderEscrowProtectionFixture {
    bytes32 private constant SECOND = keccak256("second issue");
    bytes32 private constant REPLACED = keccak256("replaced delivery");

    /// @dev Silence earned the final payment, and the long stop passed too.
    function _earned(uint32 reinspection) private returns (bytes32 key) {
        key = _inspecting(true, reinspection);
        vm.warp(policy.longStopAt + 1);
        assertLt(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp());
    }

    function _paidInFull(bytes32 key) private {
        uint256 before = token.balanceOf(agreement.buyer);
        _expire(key);
        assertEq(token.balanceOf(agreement.buyer), before);
        assertEq(uint8(escrow.getTrade(key).phase), uint8(OrderEscrowTypes.Phase.Closed));
        _conserved();
    }

    function _disputeRefused(bytes32 key, address company) private {
        vm.prank(company);
        vm.expectRevert(OrderEscrowLifecycle.InspectionPeriodEnded.selector);
        escrow.protectDispute(key, keccak256("a late complaint"));
    }

    // The payment that silence earned.

    function testALaterIssueDelaysAnEarnedPaymentAndCannotRedirectIt() public {
        bytes32 key = _earned(0);
        _settleRefused(key, 0, agreement.finalTranche);
        _hold(key);
        _expireRefused(key, OrderEscrowLifecycle.OrderUnderReview.selector);
        _settleRefused(key, 0, agreement.finalTranche);
        _settleRefused(key, 30_000_000, 10_000_000);
        _disputeRefused(key, agreement.buyer);
        _disputeRefused(key, agreement.supplier);
        _resolve(key, bytes32(0));
        _paidInFull(key);
    }

    function testCorrectedEvidenceOfALaterIssueLeavesTheEarnedPayment() public {
        for (uint32 reinspection = 0; reinspection <= 1 days; reinspection += 1 days) {
            uint256 state = vm.snapshotState();
            bytes32 key = _earned(reinspection);
            uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
            _hold(key);
            _resolve(key, REPLACED);
            assertEq(escrow.getTrade(key).deliveryEvidence, REPLACED);
            assertTrue(escrow.getTrade(key).silenceCounts);
            assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
            _settleRefused(key, 0, agreement.finalTranche);
            _paidInFull(key);
            vm.revertToState(state);
        }
    }

    function testEveryLaterIssueNeedsItsReviewBeforeTheEarnedPayment() public {
        bytes32 key = _earned(0);
        _hold(key);
        _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
        _resolve(key, bytes32(0));
        _expireRefused(key, OrderEscrowLifecycle.OrderUnderReview.selector);
        _disputeRefused(key, agreement.buyer);
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, SECOND, REVIEW, bytes32(0), GRAMS, 0);
        _paidInFull(key);
    }

    function testALostOracleLeavesTheEarnedPaymentToTheSupplierDuringALaterReview() public {
        bytes32 key = _earned(0);
        _hold(key);
        _settleRefused(key, agreement.finalTranche, 0);
        escrow.stopOracleForTesting();
        _settleRefused(key, 0, agreement.finalTranche);
        _settleRefused(key, 39_990_000, 10_000);
        _settle(key, agreement.finalTranche, 0);
        _conserved();
    }

    // An issue from before the inspection ended.

    function testATimelyIssueCanStillChangeTheResultWhenItIsRecordedLate() public {
        bytes32 key = _earned(0);
        _hold(key, CORRECTION, escrow.getTrade(key).inspectionEndsAt - 1);
        _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("reported in time"));
        _settle(key, 0, agreement.finalTranche);
        _conserved();
    }

    function testATimelyIssueUnderReviewLeavesTheOrderToGovernanceAfterTheLongStop() public {
        bytes32 key = _inspecting(true, 0);
        _hold(key);
        vm.warp(policy.longStopAt + 1);
        // The inspection is paused, so an issue that is raised now is timely as well.
        _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
        _settle(key, 0, agreement.finalTranche);
        _conserved();
    }

    function testAnUnfoundedTimelyIssueLeavesTheEarnedPayment() public {
        bytes32 key = _earned(0);
        _hold(key, CORRECTION, escrow.getTrade(key).inspectionEndsAt - 1);
        _resolve(key, bytes32(0));
        _disputeRefused(key, agreement.buyer);
        // The next issue is judged by its own time.
        _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
        _disputeRefused(key, agreement.buyer);
        _settleRefused(key, 0, agreement.finalTranche);
    }

    /// @dev One issue from before the end and one from after it, both under review.
    function _timelyAndLate(uint32 reinspection, bool lateFirst) private returns (bytes32 key) {
        key = _earned(reinspection);
        uint64 timely = escrow.getTrade(key).inspectionEndsAt - 1;
        if (lateFirst) _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
        _hold(key, CORRECTION, timely);
        if (!lateFirst) _hold(key, SECOND, uint64(vm.getBlockTimestamp()));
    }

    function _resolveSecond(bytes32 key, bytes32 corrected) private {
        uint64 deliveredAt = corrected == bytes32(0) ? 0 : escrow.getTrade(key).inspectionOpenedAt;
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, SECOND, REVIEW, corrected, GRAMS, deliveredAt);
    }

    function testALaterIssueCannotUseAnUnfoundedTimelyOne() public {
        for (uint256 order = 0; order < 2; ++order) {
            uint256 state = vm.snapshotState();
            bytes32 key = _timelyAndLate(0, order == 1);
            _resolve(key, bytes32(0));
            _settleRefused(key, 0, agreement.finalTranche);
            _disputeRefused(key, agreement.buyer);
            _resolveSecond(key, bytes32(0));
            _paidInFull(key);
            vm.revertToState(state);
        }
    }

    function testCorrectedEvidenceOfALaterIssueChangesNothingWhileATimelyOneIsOpen() public {
        for (uint32 reinspection = 0; reinspection <= 1 days; reinspection += 1 days) {
            uint256 state = vm.snapshotState();
            bytes32 key = _timelyAndLate(reinspection, false);
            uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
            _resolveSecond(key, REPLACED);
            assertTrue(escrow.getTrade(key).silenceCounts);
            assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
            _resolve(key, bytes32(0));
            _paidInFull(key);
            vm.revertToState(state);
        }
    }

    function testALaterReviewPausesTheReinspectionOfATimelyIssue() public {
        bytes32 key = _timelyAndLate(1 days, false);
        _resolve(key, REPLACED);
        // The buyer cannot accept while the other review is open, so none of the new period runs.
        vm.warp(vm.getBlockTimestamp() + 3 days);
        uint256 state = vm.snapshotState();
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("the replaced goods are short"));
        vm.revertToState(state);
        _resolveSecond(key, bytes32(0));
        assertEq(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp() + 1 days);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
    }

    function testATimelyIssueStillGivesTheSignedReinspection() public {
        bytes32 key = _earned(1 days);
        _hold(key, CORRECTION, escrow.getTrade(key).inspectionEndsAt - 1);
        _resolve(key, REPLACED);
        assertEq(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp() + 1 days);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("the replaced goods are short"));
    }

    function testAnIssueNeedsATimeThatPassed() public {
        bytes32 key = _inspecting(true, 0);
        uint64 current = uint64(vm.getBlockTimestamp());
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.holdForCorrection(key, CORRECTION, 0);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.holdForCorrection(key, CORRECTION, current + 1);
        escrow.holdForCorrection(key, CORRECTION, current);
        vm.stopPrank();
    }

    // Approvals and the evidence they were given on.

    function _awaitingDelivery() private returns (bytes32 key) {
        key = _agree(false, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.longStopAt + 1);
    }

    function _propose(bytes32 key) private returns (uint256 id) {
        vm.prank(escrow.ADMIN_ONE());
        id = escrow.proposeResolution(key, 0, agreement.finalTranche, keccak256("award"));
    }

    function _staleThenReplaced(bytes32 key, uint256 stale) private {
        address admin = escrow.ADMIN_TWO();
        vm.prank(admin);
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(stale);
        _settle(key, agreement.finalTranche, 0);
        _conserved();
    }

    function testADispatchMakesAnEarlierApprovalStale() public {
        bytes32 key = _awaitingDelivery();
        uint256 id = _propose(key);
        uint64 departedAt = escrow.getTrade(key).handedOverAt;
        vm.prank(escrow.ORACLE());
        escrow.confirmDispatch(key, keccak256("dispatch"), departedAt);
        _staleThenReplaced(key, id);
    }

    function testANewDeadlineNoticeMakesAnEarlierApprovalStale() public {
        bytes32 key = _awaitingDelivery();
        uint256 id = _propose(key);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.Delivery);
        _staleThenReplaced(key, id);
    }

    function testRepeatingTheSameNoticeKeepsTheApproval() public {
        bytes32 key = _awaitingDelivery();
        _notice(key, OrderEscrowTypes.PerformanceMilestone.Delivery);
        uint256 id = _propose(key);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.Delivery);
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(id);
        assertEq(escrow.getTrade(key).remaining, 0);
        _conserved();
    }

    function testEvidenceOfOneOrderDoesNotTouchAnother() public {
        bytes32 key = _awaitingDelivery();
        uint256 id = _propose(key);
        vm.warp(1 days);
        token.mint(agreement.buyer, TOTAL);
        agreement.orderId = keccak256("another order");
        bytes32 other = fundOrder();
        _release(other, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.longStopAt + 2);
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(id);
        assertEq(escrow.getTrade(key).remaining, 0);
        assertEq(escrow.getTrade(other).remaining, agreement.finalTranche);
    }
}
