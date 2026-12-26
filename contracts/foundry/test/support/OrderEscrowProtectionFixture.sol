// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFixture, OrderEscrowFundingHarness} from "./OrderEscrowFixture.sol";

/// @dev Short steps through one order's life. All terms are synthetic.
abstract contract OrderEscrowProtectionFixture is OrderEscrowFixture {
    uint64 internal constant GRAMS = 2_000_000_000;
    uint256 internal constant FEES = 13_000_000;
    bytes32 internal constant DELIVERY = keccak256("verified delivery");
    bytes32 internal constant CORRECTION = keccak256("corrected receipt");
    bytes32 internal constant REVIEW = keccak256("authorized review");

    function _agree(bool silence, uint32 reinspection, bool refund, uint64 feesKept) internal returns (bytes32) {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = true;
        limits.permitsOriginRefund = true;
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, limits);
        policy.allowsDeemedAcceptance = silence;
        policy.reinspectionSeconds = reinspection;
        policy.allowsOriginRefund = refund;
        policy.feesKeptBeforeOrigin = feesKept;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        return fundOrder();
    }

    function _release(bytes32 key, uint64 handedOverAt) internal {
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), GRAMS, handedOverAt);
    }

    function _deliver(bytes32 key, uint64 deliveredAt) internal {
        _open(key, deliveredAt, true);
    }

    function _open(bytes32 key, uint64 deliveredAt, bool silenceAgreed) internal {
        vm.startPrank(escrow.ORACLE());
        escrow.confirmDispatch(key, keccak256("dispatch"), escrow.getTrade(key).handedOverAt);
        escrow.openInspection(
            key, policy.destinationEvidenceHash, DELIVERY, keccak256("notice"), GRAMS, deliveredAt, silenceAgreed
        );
        vm.stopPrank();
    }

    function _inspecting(bool silence, uint32 reinspection) internal returns (bytes32 key) {
        key = _agree(silence, reinspection, false, 0);
        _release(key, uint64(vm.getBlockTimestamp()));
        _deliver(key, uint64(vm.getBlockTimestamp()));
    }

    function _notice(bytes32 key, OrderEscrowTypes.PerformanceMilestone milestone) internal {
        vm.prank(escrow.ORACLE());
        escrow.recordDeadlineNotice(key, milestone, keccak256("deadline notice"));
    }

    function _hold(bytes32 key) internal {
        _hold(key, CORRECTION, uint64(vm.getBlockTimestamp()));
    }

    function _hold(bytes32 key, bytes32 correction, uint64 raisedAt) internal {
        vm.prank(escrow.ORACLE());
        escrow.holdForCorrection(key, correction, raisedAt);
    }

    /// No evidence means that the review changed nothing.
    function _reviewed(bytes32 evidence, uint64 deliveredAt)
        internal
        view
        returns (OrderEscrowTypes.Replacement memory)
    {
        return evidence == bytes32(0) ? _unchanged() : _arrival(evidence, GRAMS, deliveredAt);
    }

    function _resolve(bytes32 key, bytes32 correctedDelivery) internal {
        OrderEscrowTypes.Replacement memory replacement =
            _reviewed(correctedDelivery, escrow.getTrade(key).inspectionOpenedAt);
        vm.prank(escrow.ORACLE());
        escrow.resolveCorrection(key, CORRECTION, REVIEW, replacement);
    }

    function _expire(bytes32 key) internal {
        vm.prank(escrow.RELAYER());
        escrow.releaseAfterInspectionExpiry(key);
    }

    function _expireRefused(bytes32 key, bytes4 reason) internal {
        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        vm.expectRevert(reason);
        escrow.releaseAfterInspectionExpiry(key);
    }

    function _settle(bytes32 key, uint256 supplierAmount, uint256 buyerAmount) internal {
        vm.prank(escrow.ADMIN_ONE());
        uint256 id = escrow.proposeResolution(key, supplierAmount, buyerAmount, keccak256("award"));
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(id);
    }

    function _settleRefused(bytes32 key, uint256 supplierAmount, uint256 buyerAmount) internal {
        address admin = escrow.ADMIN_ONE();
        vm.prank(admin);
        vm.expectRevert(OrderEscrowTypes.InvalidAllocation.selector);
        escrow.proposeResolution(key, supplierAmount, buyerAmount, keccak256("award"));
    }

    function _conserved() internal view {
        assertEq(token.balanceOf(address(escrow)), escrow.totalProtected() + escrow.treasuryAccrued());
        assertEq(
            token.balanceOf(agreement.buyer) + token.balanceOf(agreement.supplier) + token.balanceOf(address(escrow)),
            3 * TOTAL
        );
    }
}
