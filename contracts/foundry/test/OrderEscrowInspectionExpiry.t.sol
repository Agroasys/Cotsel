// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFixture, OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";

contract OrderEscrowInspectionExpiryTest is OrderEscrowFixture {
    function testMissedDeliveryNoticeStartsSignedCureWithoutAllocatingFunds() public {
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        vm.warp(36 days);
        bytes32 notice = keccak256("delivered deadline notice");
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.recordDeadlineNotice(key, OrderEscrowTypes.PerformanceMilestone.Delivery, notice);

        vm.warp(policy.deliveryBy + 1 days);
        uint256 expectedCureEnd = vm.getBlockTimestamp() + policy.cureSeconds;
        assertEq(
            escrow.recordDeadlineNotice(key, OrderEscrowTypes.PerformanceMilestone.Delivery, notice), expectedCureEnd
        );
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        assertEq(
            escrow.recordDeadlineNotice(key, OrderEscrowTypes.PerformanceMilestone.Delivery, notice), expectedCureEnd
        );
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.recordDeadlineNotice(key, OrderEscrowTypes.PerformanceMilestone.Delivery, keccak256("replacement"));
        vm.stopPrank();
        assertEq(escrow.totalProtected(), agreement.finalTranche);
        assertEq(escrow.getTrade(key).policy.deliveryBy, policy.deliveryBy);
    }

    function testSilenceKeepsFundsProtectedWithoutAgreedExpiry() public {
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("delivery"),
            keccak256("notice"),
            2_000_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds + 1);
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterInspectionExpiry(key);
        assertEq(escrow.getTrade(key).remaining, agreement.finalTranche);
    }

    function testExpressExpiryPolicyRequiresFullWindow() public {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = true;
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, limits);
        policy.allowsDeemedAcceptance = true;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("delivery"),
            keccak256("notice"),
            2_000_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
        vm.stopPrank();

        uint256 deadline = vm.getBlockTimestamp() + policy.inspectionSeconds;
        vm.warp(deadline - 1);
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterInspectionExpiry(key);
        vm.warp(deadline);
        vm.prank(escrow.RELAYER());
        escrow.releaseAfterInspectionExpiry(key);
        assertEq(escrow.totalProtected(), 0);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
    }

    function testStoppedOracleBlocksReleaseBySilence() public {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = true;
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, limits);
        policy.allowsDeemedAcceptance = true;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("delivery"),
            keccak256("notice"),
            2_000_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + policy.inspectionSeconds);
        escrow.stopOracleForTesting();
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterInspectionExpiry(key);
        assertEq(escrow.totalProtected(), agreement.finalTranche);
    }
}
