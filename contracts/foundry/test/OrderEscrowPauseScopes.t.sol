// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowFixture} from "./support/OrderEscrowFixture.sol";

/// @dev What each pause stops. The global pause does not reach the fees, which have a pause of their own.
contract OrderEscrowPauseScopesTest is OrderEscrowFixture {
    bytes32 private first;
    bytes32 private second;

    function testGlobalPauseStopsEveryOrderButNotTheFees() public {
        _twoOrdersAndFees();
        vm.prank(escrow.ADMIN_ONE());
        escrow.pause();
        _expectFlags(true, false, false);
        _expectBlocked(first);
        _expectBlocked(second);
        _sweep(keccak256("during global pause"));
    }

    function testClaimsPauseStopsTheFeesButNoOrder() public {
        _twoOrdersAndFees();
        vm.prank(escrow.ADMIN_ONE());
        escrow.pauseClaims();
        _expectFlags(false, true, false);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 1);
        address receiver = escrow.TREASURY_RECEIVER();
        vm.prank(escrow.TREASURY());
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(keccak256("during claims pause"), 1, receiver, deadline);
        _release(first);
        _release(second);
    }

    function testOrderPauseStopsOneOrderOnly() public {
        _twoOrdersAndFees();
        vm.prank(escrow.ADMIN_ONE());
        escrow.pauseTrade(uint256(first));
        _expectFlags(false, false, true);
        assertFalse(escrow.orderPaused(second));
        _expectBlocked(first);
        _release(second);
        _sweep(keccak256("during order pause"));
    }

    /// @dev Containing both the orders and the fees takes both pauses.
    function testBothPausesStopOrdersAndFees() public {
        _twoOrdersAndFees();
        vm.startPrank(escrow.ADMIN_ONE());
        escrow.pause();
        escrow.pauseClaims();
        vm.stopPrank();
        _expectFlags(true, true, false);
        _expectBlocked(first);
        uint256 fees = escrow.treasuryAccrued();
        address receiver = escrow.TREASURY_RECEIVER();
        vm.prank(escrow.TREASURY());
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(keccak256("contained"), fees, receiver, vm.getBlockTimestamp() + 1);
        assertEq(escrow.treasuryAccrued(), fees);
    }

    /// @dev Two funded orders wait for their first release, and a third one has already earned fees.
    function _twoOrdersAndFees() private {
        first = fundOrder();
        agreement.orderId = bytes32(uint256(1958));
        second = fundOrder();
        agreement.orderId = bytes32(uint256(1959));
        _release(fundOrder());
        assertGt(escrow.treasuryAccrued(), 0);
    }

    function _expectFlags(bool global, bool claims, bool firstOrder) private view {
        assertEq(escrow.globallyPaused(), global);
        assertEq(escrow.claimsPaused(), claims);
        assertEq(escrow.orderPaused(first), firstOrder);
    }

    function _release(bytes32 key) private {
        uint256 before = token.balanceOf(agreement.supplier);
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        assertEq(token.balanceOf(agreement.supplier), before + agreement.firstTranche);
    }

    function _expectBlocked(bytes32 key) private {
        uint64 at = uint64(vm.getBlockTimestamp());
        vm.prank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowControls.RestrictedOrderAction.selector);
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, at);
        assertEq(escrow.getTrade(key).remaining, TOTAL);
    }

    function _sweep(bytes32 batch) private {
        uint256 fees = escrow.treasuryAccrued();
        address receiver = escrow.TREASURY_RECEIVER();
        vm.prank(escrow.TREASURY());
        escrow.claimTreasuryExact(batch, fees, receiver, vm.getBlockTimestamp() + 1);
        assertEq(token.balanceOf(receiver), fees);
        assertEq(escrow.treasuryAccrued(), 0);
    }
}
