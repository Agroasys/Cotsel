// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowProtectionFixture} from "./support/OrderEscrowProtectionFixture.sol";

/// @dev Money that waits must stay payable: a stubborn administrator or a refused transfer only delays it.
contract OrderEscrowLivenessTest is OrderEscrowProtectionFixture {
    bytes32 private constant AWARD = keccak256("award");

    function _disputed() private returns (bytes32 key) {
        key = _inspecting(false, 0);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("dispute"));
    }

    function _propose(address admin, bytes32 key, uint256 supplierAmount) private returns (uint256 id) {
        uint256 rest = escrow.getTrade(key).remaining - supplierAmount;
        vm.prank(admin);
        id = escrow.proposeResolution(key, supplierAmount, rest, AWARD);
    }

    function _approveRefused(address admin, uint256 id) private {
        vm.prank(admin);
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(id);
    }

    function testAProposalWithoutSupportHoldsTheOrderUntilItExpires() public {
        bytes32 key = _disputed();
        (address first, address second) = (escrow.ADMIN_ONE(), escrow.ADMIN_TWO());
        uint256 unsupported = _propose(first, key, 0);
        uint256 rest = escrow.getTrade(key).remaining;
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        vm.prank(second);
        vm.expectRevert(OrderEscrowTypes.ActiveResolutionExists.selector);
        escrow.proposeResolution(key, rest, 0, AWARD);

        vm.warp(vm.getBlockTimestamp() + 1);
        _approveRefused(second, unsupported);
        uint256 supported = _propose(second, key, rest);
        vm.prank(first);
        escrow.approveResolution(supported);
        assertEq(token.balanceOf(agreement.supplier), TOTAL - FEES);
        _conserved();
    }

    /// @dev The contract has no cancellation. An administrator can propose again after each expiry, so a stubborn
    ///      one must be replaced. The replacement frees the order at once.
    function testReplacingAnAdministratorFreesTheOrderAtOnce() public {
        bytes32 key = _disputed();
        uint256 first = _propose(escrow.ADMIN_ONE(), key, 0);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        uint256 again = _propose(escrow.ADMIN_ONE(), key, 0);
        assertGt(again, first);

        escrow.advanceGovernanceForTesting();
        _approveRefused(escrow.ADMIN_TWO(), again);
        _settle(key, escrow.getTrade(key).remaining, 0);
        _conserved();
    }

    function testARefusedTransferKeepsAnEarnedPayment() public {
        bytes32 key = _inspecting(true, 0);
        uint256 rest = escrow.getTrade(key).remaining;
        vm.warp(escrow.getTrade(key).inspectionEndsAt);
        _refuse(agreement.supplier, rest);
        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        vm.expectRevert("refused");
        escrow.releaseAfterInspectionExpiry(key);
        assertEq(escrow.getTrade(key).remaining, rest);
        _conserved();

        vm.clearMockedCalls();
        _expire(key);
        assertEq(token.balanceOf(agreement.supplier), TOTAL - FEES);
        _conserved();
    }

    /// @dev A split pays both companies or neither. While one address cannot receive, the other waits too.
    function testARefusedTransferPaysNeitherSideOfASplit() public {
        bytes32 key = _disputed();
        uint256 rest = escrow.getTrade(key).remaining;
        uint256 id = _propose(escrow.ADMIN_ONE(), key, 10_000_000);
        uint256 paid = token.balanceOf(agreement.supplier);
        _refuse(agreement.buyer, rest - 10_000_000);
        address second = escrow.ADMIN_TWO();
        vm.prank(second);
        vm.expectRevert("refused");
        escrow.approveResolution(id);
        assertEq(token.balanceOf(agreement.supplier), paid);
        assertEq(escrow.getTrade(key).remaining, rest);

        vm.clearMockedCalls();
        vm.prank(second);
        escrow.approveResolution(id);
        assertEq(token.balanceOf(agreement.supplier), paid + 10_000_000);
        _conserved();
    }

    function _refuse(address receiver, uint256 amount) private {
        vm.mockCallRevert(address(token), abi.encodeCall(IERC20.transfer, (receiver, amount)), "refused");
    }
}
