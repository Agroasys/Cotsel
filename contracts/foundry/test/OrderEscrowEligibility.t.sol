// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev When silence, governance and a paused inspection decide the final payment.
contract OrderEscrowEligibilityTest is OrderEscrowProtectionFixture {
    // A hold pauses the inspection.

    function testAHoldGivesTheBuyerTheHeldTimeBack() public {
        bytes32 key = _inspecting(true, 0);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        vm.warp(endsAt - 1 hours);
        _hold(key);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        _resolve(key, bytes32(0));
        assertTrue(escrow.getTrade(key).silenceCounts);
        assertEq(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp() + 1 hours);
        vm.warp(vm.getBlockTimestamp() + 1 hours - 1);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        vm.warp(vm.getBlockTimestamp() + 1);
        _expire(key);
        _conserved();
    }

    function testOverlappingHoldsGiveBackOnlyTheTimeThatPassed() public {
        bytes32 key = _inspecting(true, 0);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        bytes32 second = keccak256("second correction");
        _hold(key);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(escrow.ORACLE());
        escrow.holdForCorrection(key, second, uint64(vm.getBlockTimestamp()));
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _resolve(key, bytes32(0));
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, second, REVIEW, bytes32(0), 0, 0);
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt + 3 days);
    }

    function testAHarmlessReviewKeepsAnEarnedPayment() public {
        bytes32 key = _inspecting(true, 0);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        vm.warp(endsAt);
        _hold(key);
        vm.warp(endsAt + 5 days);
        _resolve(key, bytes32(0));
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
        _expire(key);
        _conserved();
    }

    // Silence needs the agreement of the verified record too.

    function testTheRecordCanEndSilenceButNeverStartIt() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        _open(key, uint64(vm.getBlockTimestamp()), false);
        assertFalse(escrow.getTrade(key).silenceCounts);
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds);
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);

        token.mint(agreement.buyer, TOTAL);
        vm.warp(1 days);
        bytes32 explicitOnly = _agree(false, 0, false, 0);
        _release(explicitOnly, uint64(vm.getBlockTimestamp()));
        _open(explicitOnly, uint64(vm.getBlockTimestamp()), true);
        assertFalse(escrow.getTrade(explicitOnly).silenceCounts);
    }

    // The long stop.

    function testLongStopLeavesARunningExplicitOnlyInspectionToTheBuyer() public {
        bytes32 key = _agree(false, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.longStopAt - 1 days);
        _deliver(key, policy.deliveryBy);
        uint64 endsAt = escrow.getTrade(key).inspectionEndsAt;
        vm.warp(endsAt - 1);
        assertGt(vm.getBlockTimestamp(), policy.longStopAt);
        _settleRefused(key, 0, agreement.finalTranche);
        vm.warp(endsAt);
        _settle(key, 0, agreement.finalTranche);
        _conserved();
    }

    // The Oracle is lost.

    function testGovernancePaysOnlyTheEarnedResultWhenTheOracleIsLost() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(policy.longStopAt + 1);
        // While the Oracle works, the ordinary payment is the only route.
        _settleRefused(key, agreement.finalTranche, 0);
        escrow.stopOracleForTesting();
        _expireRefused(key, OrderEscrowLifecycle.InvalidAcceptance.selector);
        _settleRefused(key, 0, agreement.finalTranche);
        _settleRefused(key, agreement.finalTranche - 10_000, 10_000);
        _settle(key, agreement.finalTranche, 0);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
        _conserved();
    }

    function testALostOracleOpensNothingBeforeTheLongStopOrTheDeadline() public {
        bytes32 key = _agree(true, 0, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        vm.warp(policy.longStopAt - 1 days);
        _deliver(key, policy.deliveryBy);
        escrow.stopOracleForTesting();
        _settleRefused(key, agreement.finalTranche, 0);
        vm.warp(escrow.getTrade(key).inspectionEndsAt - 1);
        assertGt(vm.getBlockTimestamp(), policy.longStopAt);
        _settleRefused(key, agreement.finalTranche, 0);
        vm.warp(vm.getBlockTimestamp() + 1);
        _settle(key, agreement.finalTranche, 0);
    }

    function testAPauseStillStopsThePaymentWhenTheOracleIsLost() public {
        bytes32 key = _inspecting(true, 0);
        vm.warp(policy.longStopAt + 1);
        escrow.stopOracleForTesting();
        address admin = escrow.ADMIN_ONE();
        vm.startPrank(admin);
        escrow.pauseTrade(uint256(key));
        vm.expectRevert();
        escrow.proposeResolution(key, agreement.finalTranche, 0, keccak256("award"));
        vm.stopPrank();
    }

    // The accounts use whole cents.

    function testAnAllocationBelowOneCentIsRefusedBeforeApproval() public {
        bytes32 key = _inspecting(false, 0);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("short weight"));
        _settleRefused(key, 1, agreement.finalTranche - 1);
        _settleRefused(key, 9_999, agreement.finalTranche - 9_999);
        _settle(key, 10_000, agreement.finalTranche - 10_000);
        _conserved();
    }

    function testFundingNeedsWholeCents() public {
        policy.allowsOriginRefund = false;
        policy.feesKeptBeforeOrigin = 1;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        _fundRefused();
        policy.feesKeptBeforeOrigin = 0;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        agreement.logisticsFee += 1;
        agreement.total += 1;
        _fundRefused();
    }

    function _fundRefused() private {
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(agreement));
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingTerms.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
    }
}
