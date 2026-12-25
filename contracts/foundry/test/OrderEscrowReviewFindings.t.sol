// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev Regressions from the independent review of late notice, corrections and governed allocation.
contract OrderEscrowReviewFindingsTest is OrderEscrowProtectionFixture {
    bytes32 private constant REPLACED = keccak256("replaced delivery");

    function _review(bytes32 key, bytes32 correction, bytes32 evidence, uint64 deliveredAt) private {
        vm.startPrank(escrow.ORACLE());
        escrow.holdForCorrection(key, correction, uint64(vm.getBlockTimestamp()));
        escrow.resolveCorrection(key, correction, REVIEW, evidence, GRAMS, deliveredAt);
        vm.stopPrank();
    }

    function _proposeRefund(bytes32 key) private returns (uint256 id) {
        vm.prank(escrow.ADMIN_ONE());
        id = escrow.proposeResolution(key, 0, agreement.finalTranche, keccak256("award"));
    }

    function _approvalRefused(uint256 id) private {
        address admin = escrow.ADMIN_TWO();
        vm.prank(admin);
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(id);
    }

    function testNoticeAfterALateDeliveryDoesNotExcuseIt() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        uint64 delivered = policy.deliveryBy + 35 days;
        vm.warp(delivered + 2 days);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.Delivery);
        _deliver(key, delivered);
        assertFalse(escrow.getTrade(key).silenceCounts);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
    }

    function testNoticeAfterALateHandoverDoesNotExcuseIt() public {
        bytes32 key = _agree(false, 0, true, 0);
        uint64 handedOver = policy.originHandoverBy + 1 days;
        vm.warp(handedOver + 1 hours);
        _notice(key, OrderEscrowTypes.PerformanceMilestone.OriginCustody);
        address oracle = escrow.ORACLE();
        vm.prank(oracle);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), GRAMS, handedOver);
        // A handover inside the cure period that the notice started still pays.
        _release(key, uint64(vm.getBlockTimestamp()));
        _conserved();
    }

    function testACorrectionThatShowsLateDeliveryEndsSilence() public {
        bytes32 key = _agree(true, 1 days, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.deliveryBy + 1 days);
        _deliver(key, policy.deliveryBy);
        assertTrue(escrow.getTrade(key).silenceCounts);
        _review(key, CORRECTION, REPLACED, policy.deliveryBy + 1);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
    }

    function testACorrectionNeverTurnsSilenceBackOn() public {
        bytes32 key = _agree(true, 1 days, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.deliveryBy + 1 days);
        _deliver(key, policy.deliveryBy + 1);
        _review(key, CORRECTION, REPLACED, policy.deliveryBy);
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
    }

    function testReplacedEvidenceCannotReturnAndReviveAnAcceptance() public {
        bytes32 key = _inspecting(true, 0);
        uint64 deliveredAt = uint64(vm.getBlockTimestamp());
        uint64 expiresAt = deliveredAt + 30 days;
        (bytes memory first,) = signed(escrow.acceptanceDigest(key, expiresAt));
        _review(key, CORRECTION, REPLACED, deliveredAt);
        vm.startPrank(escrow.ORACLE());
        escrow.holdForCorrection(key, keccak256("second"), uint64(vm.getBlockTimestamp()));
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.resolveCorrection(key, keccak256("second"), REVIEW, DELIVERY, GRAMS, deliveredAt);
        escrow.resolveCorrection(key, keccak256("second"), REVIEW, bytes32(0), GRAMS, 0);
        vm.stopPrank();
        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterAcceptance(key, expiresAt, first);
    }

    function testACompletedReviewMakesAnEarlierApprovalStale() public {
        bytes32 key = _inspecting(false, 0);
        vm.warp(policy.longStopAt + 1);
        uint256 harmless = _proposeRefund(key);
        _review(key, CORRECTION, bytes32(0), 0);
        _approvalRefused(harmless);
        _settle(key, 0, agreement.finalTranche);
        _conserved();
    }

    function testLongStopLeavesALiveInspectionToTheBuyer() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.longStopAt - 1 days);
        _deliver(key, policy.deliveryBy);
        vm.warp(policy.longStopAt + 1);
        assertGt(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp());
        _settleRefused(key, 0, agreement.finalTranche);
        // The buyer can still object in time, and that opens the governed route.
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("short weight"));
        _settle(key, 0, agreement.finalTranche);
        _conserved();
    }

    function testEveryHeldCorrectionNeedsItsOwnReview() public {
        bytes32 key = _inspecting(true, 1 days);
        bytes32 typo = keccak256("typo");
        _hold(key);
        vm.startPrank(escrow.ORACLE());
        escrow.holdForCorrection(key, typo, uint64(vm.getBlockTimestamp()));
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.holdForCorrection(key, typo, uint64(vm.getBlockTimestamp()));
        escrow.resolveCorrection(key, typo, REVIEW, bytes32(0), GRAMS, 0);
        vm.stopPrank();
        vm.warp(escrow.getTrade(key).inspectionEndsAt);
        _expireRefused(key, OrderEscrowLifecycle.OrderUnderReview.selector);
        _resolve(key, bytes32(0));
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        vm.warp(escrow.getTrade(key).inspectionEndsAt);
        _expire(key);
        _conserved();
    }
}
