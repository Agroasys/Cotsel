// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderEscrowControls} from "cotsel-contracts/OrderEscrowControls.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {EscrowRecoveryRegistry} from "cotsel-contracts/EscrowRecoveryRegistry.sol";
import {OrderEscrowFixture, OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";

contract OrderEscrowFundingTest is OrderEscrowFixture {
    function testOneOrderCanFundOnceAndOtherOrdersRemainIndependent() public {
        bytes32 digest = escrow.fundingDigest(agreement);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(digest);
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        (bytes32 key, bytes32 actual) = escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
        assertEq(actual, digest);
        assertEq(escrow.fundedAgreement(key), digest);
        assertEq(token.balanceOf(address(escrow)), TOTAL);
        vm.expectRevert(OrderEscrowFunding.OrderAlreadyFunded.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);

        agreement.orderId = bytes32(uint256(1958));
        (buyerSig, supplierSig) = signed(escrow.fundingDigest(agreement));
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(agreement));
        (bytes32 secondKey,) =
            escrow.fund(agreement, policy, buyerSig, supplierSig, tokenAuthorization(address(escrow)));
        assertNotEq(secondKey, key);
        assertEq(token.balanceOf(address(escrow)), 2 * TOTAL);
    }

    function testDifferentDeploymentCannotReuseConsent() public {
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFundingHarness other = new OrderEscrowFundingHarness(address(token), NAMESPACE, exampleLimits());
        assertEq(other.orderKey(agreement.orderId), escrow.orderKey(agreement.orderId));
        other.approve(other.orderKey(agreement.orderId), other.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(other));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingConsent.selector);
        other.fund(agreement, policy, buyerSig, supplierSig, authorization);
        assertEq(token.balanceOf(address(other)), 0);
    }

    function testDifferentChainCannotReuseConsent() public {
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        vm.chainId(block.chainid + 1);
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingConsent.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testTokenAuthorizationForAnotherAgreementCannotFund() public {
        OrderEscrowFunding.TokenAuthorization memory other = tokenAuthorization(address(escrow));
        agreement.orderId = bytes32(uint256(1958));
        bytes32 digest = escrow.fundingDigest(agreement);
        escrow.approve(escrow.orderKey(agreement.orderId), digest);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(digest);
        vm.expectRevert(OrderEscrowFunding.InvalidFundingConsent.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, other);
        assertEq(token.balanceOf(address(escrow)), 0);
        escrow.fund(agreement, policy, buyerSig, supplierSig, tokenAuthorization(address(escrow)));
        assertEq(token.balanceOf(address(escrow)), TOTAL);
    }

    function testSupersededRevisionCannotFund() public {
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFunding.Agreement memory revised = agreement;
        revised.revision++;
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(revised));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
    }

    function testTokenFailureRollsBackReservation() public {
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        OrderEscrowFunding.TokenAuthorization memory expiredAuthorization = authorization;
        expiredAuthorization.validBefore = vm.getBlockTimestamp();
        vm.expectRevert();
        escrow.fund(agreement, policy, buyerSig, supplierSig, expiredAuthorization);
        assertEq(escrow.fundedAgreement(escrow.orderKey(agreement.orderId)), bytes32(0));
        escrow.fund(agreement, policy, buyerSig, supplierSig, tokenAuthorization(address(escrow)));
        assertEq(token.balanceOf(address(escrow)), TOTAL);
    }

    function testConsentBindsExactSupplierAndBothSigners() public {
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.fundingDigest(agreement));
        agreement.supplier = address(0xdead);
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(escrow));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingConsent.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);

        (buyerSig,) = signed(escrow.fundingDigest(agreement));
        vm.expectRevert(OrderEscrowFunding.InvalidFundingConsent.selector);
        escrow.fund(agreement, policy, buyerSig, supplierSig, authorization);
    }

    function testImmediateAcceptanceAfterLongTransitConservesFunds() public {
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("partial custody"), 200_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("verified custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.stopPrank();
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche);
        assertEq(escrow.totalProtected(), agreement.finalTranche);
        assertEq(escrow.treasuryAccrued(), agreement.logisticsFee + agreement.platformFees);
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.releaseOrigin(
            key,
            policy.originEvidenceHash,
            keccak256("duplicate custody"),
            2_000_000_000,
            uint64(vm.getBlockTimestamp())
        );
        escrow.confirmDispatch(key, keccak256("verified dispatch"), uint64(vm.getBlockTimestamp()));
        vm.stopPrank();

        vm.warp(36 days);
        assertEq(token.balanceOf(address(escrow)), escrow.totalProtected() + escrow.treasuryAccrued());
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("partial delivery"),
            keccak256("notice"),
            200_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderEvidence.selector);
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("delivery"),
            bytes32(0),
            2_000_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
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

        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(escrow.acceptanceDigest(key, expiresAt));
        vm.startPrank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        escrow.releaseAfterAcceptance(key, expiresAt, supplierSig);
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        vm.stopPrank();
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
        assertEq(escrow.totalProtected(), 0);
        assertEq(token.balanceOf(address(escrow)), escrow.treasuryAccrued());
    }

    function testEarlyOrderProtectionDoesNotFreezeAnotherOrder() public {
        bytes32 disputed = fundOrder();
        agreement.orderId = bytes32(uint256(1958));
        bytes32 independent = fundOrder();
        vm.prank(agreement.buyer);
        escrow.protectDispute(disputed, keccak256("wrong cargo before release"));
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.OrderDisputed.selector);
        escrow.releaseOrigin(
            disputed, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.releaseOrigin(
            independent, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.stopPrank();
        assertEq(escrow.getTrade(disputed).remaining, TOTAL);
        assertEq(escrow.getTrade(independent).remaining, agreement.finalTranche);
    }

    function testRelayedDisputeNeedsAPartysCurrentSignatureForThatOrder() public {
        bytes32 key = fundOrder();
        agreement.orderId = bytes32(uint256(1958));
        bytes32 other = fundOrder();
        bytes32 evidence = keccak256("reported shortage");
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        bytes32 digest = escrow.disputeDigest(key, evidence, expiresAt);
        (bytes memory buyerSig,) = signed(digest);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xdead, digest);
        bytes memory strangerSig = abi.encodePacked(r, s, v);

        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, buyerSig);

        bytes4 refused = OrderEscrowLifecycle.InvalidDisputeAuthorization.selector;
        vm.startPrank(escrow.RELAYER());
        vm.expectRevert(refused);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, strangerSig);
        vm.expectRevert(refused);
        escrow.protectDisputeWithAuthorization(other, evidence, expiresAt, buyerSig);
        vm.expectRevert(refused);
        escrow.protectDisputeWithAuthorization(key, keccak256("replaced evidence"), expiresAt, buyerSig);
        vm.expectRevert(refused);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt + 1, buyerSig);
        vm.warp(expiresAt);
        vm.expectRevert(refused);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, buyerSig);

        vm.warp(expiresAt - 1);
        vm.expectEmit(address(escrow));
        emit OrderEscrowTypes.DisputeProtected(key, agreement.buyer, evidence);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, buyerSig);
        vm.expectRevert(OrderEscrowLifecycle.InvalidOrderState.selector);
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, buyerSig);
        vm.stopPrank();

        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowLifecycle.OrderDisputed.selector);
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        escrow.releaseOrigin(
            other, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.stopPrank();
        assertEq(escrow.getTrade(key).remaining, TOTAL);
    }

    function testBuyerCanStillProtectAPausedOrderThroughTheRelayer() public {
        bytes32 key = fundOrder();
        vm.prank(escrow.ADMIN_ONE());
        escrow.pauseTrade(uint256(key));
        bytes32 evidence = keccak256("reported shortage");
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        (bytes memory buyerSig,) = signed(escrow.disputeDigest(key, evidence, expiresAt));
        vm.prank(escrow.RELAYER());
        escrow.protectDisputeWithAuthorization(key, evidence, expiresAt, buyerSig);
        assertEq(escrow.getTrade(key).disputeEvidence, evidence);
    }

    /// The approved example: 100,000 USDC of goods, 0.5% from each party and a 4 USDC support fee.
    function testHundredThousandOrderPaysTheApprovedAmounts() public {
        agreement.logisticsFee = 0;
        agreement.platformFees = 1_004_000_000;
        agreement.firstTranche = 59_500_000_000;
        agreement.finalTranche = 40_000_000_000;
        agreement.total = 100_504_000_000;
        token.mint(agreement.buyer, agreement.total);
        uint256 buyerBefore = token.balanceOf(agreement.buyer);
        bytes32 key = fundOrder();
        assertEq(buyerBefore - token.balanceOf(agreement.buyer), 100_504_000_000);

        vm.startPrank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        assertEq(token.balanceOf(agreement.supplier), 59_500_000_000);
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
        uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
        (bytes memory buyerSig,) = signed(escrow.acceptanceDigest(key, expiresAt));
        vm.prank(escrow.RELAYER());
        escrow.releaseAfterAcceptance(key, expiresAt, buyerSig);
        assertEq(token.balanceOf(agreement.supplier), 99_500_000_000);
        assertEq(escrow.treasuryAccrued(), 1_004_000_000);
        assertEq(token.balanceOf(address(escrow)), 1_004_000_000);
    }

    function testProtectedSplitPaysOnlyFromRemainingPrincipal() public {
        bytes32 key = fundOrder();
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("verified custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("verified discrepancy"));
        bytes32 resolution = keccak256("approved synthetic resolution");
        vm.prank(escrow.ADMIN_ONE());
        vm.expectRevert(OrderEscrowLifecycle.InvalidAllocation.selector);
        escrow.proposeResolution(key, 35_000_000, 5_000_001, resolution);
        uint256 priorBuyerBalance = token.balanceOf(agreement.buyer);
        vm.prank(escrow.ADMIN_ONE());
        uint256 proposal = escrow.proposeResolution(key, 35_000_000, 5_000_000, resolution);
        vm.prank(escrow.ADMIN_ONE());
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(proposal);
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(proposal);
        assertEq(token.balanceOf(agreement.buyer), priorBuyerBalance + 5_000_000);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + 35_000_000);
        assertEq(token.balanceOf(address(escrow)), escrow.treasuryAccrued());
        assertEq(escrow.totalProtected(), 0);
        vm.prank(escrow.ADMIN_TWO());
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(proposal);
    }

    function testGovernanceChangeInvalidatesApprovalAndAllowsReplacement() public {
        bytes32 key = fundOrder();
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("reported discrepancy"));
        bytes32 resolution = keccak256("signed resolution");
        vm.prank(escrow.ADMIN_ONE());
        uint256 stale = escrow.proposeResolution(key, 35_000_000, 5_000_000, resolution);
        escrow.advanceGovernanceForTesting();
        vm.prank(escrow.ADMIN_TWO());
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(stale);
        assertEq(escrow.totalProtected(), agreement.finalTranche);
        vm.prank(escrow.ADMIN_ONE());
        uint256 current = escrow.proposeResolution(key, 35_000_000, 5_000_000, resolution);
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(current);
        assertEq(escrow.totalProtected(), 0);
    }

    function testRecoveryApprovalMakesEarlierResolutionStale() public {
        bytes32 key = fundOrder();
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("reported discrepancy"));

        address adminOne = escrow.ADMIN_ONE();
        address adminTwo = escrow.ADMIN_TWO();
        vm.startPrank(adminOne);
        uint256 resolution = escrow.proposeResolution(key, 35_000_000, 5_000_000, keccak256("resolution"));
        escrow.pauseTrade(uint256(key));
        vm.stopPrank();
        vm.prank(adminTwo);
        vm.expectRevert(OrderEscrowControls.RestrictedOrderAction.selector);
        escrow.approveResolution(resolution);

        EscrowRecoveryRegistry registry = escrow.recoveryRegistry();
        assertEq(registry.escrow(), address(escrow));
        vm.prank(adminOne);
        uint256 recoveryNonce = registry.proposeUnpause(2, uint256(key), keccak256("reviewed incident"));
        bytes32 proposalHash = registry.proposalHash();
        vm.prank(adminTwo);
        registry.approveUnpause(recoveryNonce, proposalHash);
        assertFalse(escrow.orderPaused(key));

        vm.prank(adminTwo);
        vm.expectRevert(OrderEscrowControls.InvalidResolutionApproval.selector);
        escrow.approveResolution(resolution);
        assertEq(escrow.totalProtected(), agreement.finalTranche);
    }

    function testTreasuryCanSweepAccruedFeesWithoutTouchingProtectedPrincipal() public {
        bytes32 key = fundOrder();
        address treasury = escrow.TREASURY();
        address receiver = escrow.TREASURY_RECEIVER();
        bytes32 batch = keccak256("local treasury batch");
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        vm.prank(treasury);
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(batch, 1, receiver, deadline);

        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        uint256 fees = agreement.logisticsFee + agreement.platformFees;
        vm.startPrank(treasury);
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(batch, fees + 1, receiver, deadline);
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(batch, fees, address(0xdead), deadline);
        escrow.claimTreasuryExact(batch, fees, receiver, deadline);
        vm.expectRevert(OrderEscrowControls.InvalidTreasurySweep.selector);
        escrow.claimTreasuryExact(batch, fees, receiver, deadline);
        vm.stopPrank();
        assertEq(token.balanceOf(receiver), fees);
        assertEq(token.balanceOf(address(escrow)), agreement.finalTranche);
        assertEq(escrow.totalProtected(), agreement.finalTranche);
    }

    function testFuzz_ProtectedSplitConservesRemainingPrincipal(uint256 refund) public {
        refund = bound(refund, 0, agreement.finalTranche);
        bytes32 key = fundOrder();
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("reported discrepancy"));
        vm.prank(escrow.ADMIN_ONE());
        uint256 proposal =
            escrow.proposeResolution(key, agreement.finalTranche - refund, refund, keccak256("synthetic resolution"));
        vm.prank(escrow.ADMIN_TWO());
        escrow.approveResolution(proposal);
        uint256 payeeBalances = token.balanceOf(agreement.buyer) + token.balanceOf(agreement.supplier);
        assertEq(payeeBalances + escrow.treasuryAccrued(), 3 * TOTAL);
        assertEq(token.balanceOf(address(escrow)), escrow.treasuryAccrued());
    }
}
