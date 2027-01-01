// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFixture, OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";

/// @dev Orders that name an Incoterm: verified delivery of the agreed scope pays, and a total loss after
///      risk passed has its own signed review.
contract OrderEscrowDeliveryTermsTest is OrderEscrowFixture {
    bytes32 private constant LOSS = keccak256("carrier loss certificate");
    bytes32 private constant NOTICE = keccak256("notice to both companies");

    function fundWithTerm(uint8 term, uint32 lossReviewSeconds, bool silence) private returns (bytes32) {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = silence;
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, limits);
        policy.allowsDeemedAcceptance = silence;
        policy.deliveryTerm = term;
        policy.lossReviewSeconds = lossReviewSeconds;
        policy.lossEvidenceHash = lossReviewSeconds == 0 ? bytes32(0) : keccak256("loss requirements");
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        token.mint(agreement.buyer, TOTAL);
        return fundOrder();
    }

    function releaseOrigin(bytes32 key, uint64 grams) private {
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("delivered"), grams, uint64(vm.getBlockTimestamp())
        );
    }

    function reviewLoss(bytes32 key, bytes32 requirements, uint64 lostAt) private {
        vm.prank(escrow.ORACLE());
        escrow.openLossReview(key, requirements, LOSS, NOTICE, lostAt, true);
    }

    function testVerifiedDeliveryPaysForEachTermWithoutAWeightThreshold() public {
        for (uint8 term = 1; term <= 4; ++term) {
            uint256 before = token.balanceOf(agreement.supplier);
            bytes32 key = fundWithTerm(term, 0, false);
            releaseOrigin(key, policy.minimumNetGrams - 1);
            assertEq(token.balanceOf(agreement.supplier) - before, agreement.firstTranche);
            assertEq(escrow.totalProtected(), agreement.finalTranche);
        }
    }

    function testStillNeedsTheSignedEvidenceFromTheOracleWithoutAWeight() public {
        bytes32 key = fundWithTerm(1, 0, false);
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowTypes.InvalidOrderEvidence.selector);
        escrow.releaseOrigin(
            key, policy.destinationEvidenceHash, keccak256("delivered"), 1, uint64(vm.getBlockTimestamp())
        );
        vm.stopPrank();
        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("delivered"), 0, uint64(vm.getBlockTimestamp()));
        // Nobody weighed the sealed containers. The signed evidence says that the agreed scope was delivered.
        vm.prank(escrow.ORACLE());
        escrow.releaseOrigin(key, policy.originEvidenceHash, keccak256("delivered"), 0, uint64(vm.getBlockTimestamp()));
    }

    function testAnEarlierPolicyStillPaysOnlyInsideItsSignedWeight() public {
        bytes32 key = fundOrder();
        vm.startPrank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowTypes.InvalidOrderEvidence.selector);
        escrow.releaseOrigin(
            key,
            policy.originEvidenceHash,
            keccak256("delivered"),
            policy.minimumNetGrams - 1,
            uint64(vm.getBlockTimestamp())
        );
        escrow.releaseOrigin(
            key,
            policy.originEvidenceHash,
            keccak256("delivered"),
            policy.minimumNetGrams,
            uint64(vm.getBlockTimestamp())
        );
        vm.expectRevert(OrderEscrowTypes.InvalidOrderEvidence.selector);
        escrow.openLossReview(key, bytes32(0), LOSS, NOTICE, uint64(vm.getBlockTimestamp()), true);
        vm.stopPrank();
    }

    function testPartialArrivalOpensTheOrdinaryInspection() public {
        bytes32 key = fundWithTerm(3, 5 days, true);
        releaseOrigin(key, 2_000_000_000);
        vm.startPrank(escrow.ORACLE());
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        escrow.openInspection(
            key,
            policy.destinationEvidenceHash,
            keccak256("70 arrived, 30 lost"),
            NOTICE,
            1_400_000_000,
            uint64(vm.getBlockTimestamp()),
            true
        );
        vm.stopPrank();
        assertEq(escrow.getTrade(key).inspectionEndsAt, vm.getBlockTimestamp() + policy.inspectionSeconds);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("damaged"));
        assertEq(escrow.getTrade(key).remaining, agreement.finalTranche);
    }

    function testTotalLossOpensItsOwnSignedReviewAndThenPays() public {
        bytes32 key = fundWithTerm(3, 5 days, true);
        releaseOrigin(key, 2_000_000_000);
        reviewLoss(key, policy.lossEvidenceHash, uint64(vm.getBlockTimestamp()));
        uint256 endsAt = vm.getBlockTimestamp() + 5 days;
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
        assertEq(escrow.getTrade(key).dispatchedAt, 0);
        vm.warp(endsAt - 1);
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowTypes.InvalidAcceptance.selector);
        escrow.releaseAfterInspectionExpiry(key);
        vm.warp(endsAt);
        vm.prank(escrow.RELAYER());
        escrow.releaseAfterInspectionExpiry(key);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
    }

    function testGoodsThatWereWronglyReportedLostGetTheFullInspection() public {
        policy.inspectionSeconds = 7 days;
        policy.reinspectionSeconds = 1 days;
        bytes32 key = fundWithTerm(3, 5 days, true);
        releaseOrigin(key, 2_000_000_000);
        reviewLoss(key, policy.lossEvidenceHash, uint64(vm.getBlockTimestamp()));
        vm.startPrank(escrow.ORACLE());
        bytes32 correction = keccak256("the goods arrived");
        escrow.holdForCorrection(key, correction, uint64(vm.getBlockTimestamp()));
        escrow.confirmDispatch(key, keccak256("dispatch"), uint64(vm.getBlockTimestamp()));
        escrow.resolveCorrection(
            key, correction, NOTICE, _arrival(keccak256("arrival"), 0, uint64(vm.getBlockTimestamp()))
        );
        vm.stopPrank();
        uint256 endsAt = vm.getBlockTimestamp() + 7 days;
        assertEq(escrow.getTrade(key).inspectionEndsAt, endsAt);
        vm.warp(endsAt - 1);
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowTypes.InvalidAcceptance.selector);
        escrow.releaseAfterInspectionExpiry(key);
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("damaged"));
        assertEq(escrow.getTrade(key).remaining, agreement.finalTranche);
    }

    function testBuyerCanDisputeTheLossDocuments() public {
        bytes32 key = fundWithTerm(4, 5 days, true);
        releaseOrigin(key, 2_000_000_000);
        reviewLoss(key, policy.lossEvidenceHash, uint64(vm.getBlockTimestamp()));
        vm.prank(agreement.buyer);
        escrow.protectDispute(key, keccak256("the vessel arrived"));
        vm.warp(vm.getBlockTimestamp() + 6 days);
        vm.prank(escrow.RELAYER());
        vm.expectRevert(OrderEscrowTypes.OrderDisputed.selector);
        escrow.releaseAfterInspectionExpiry(key);
    }

    function testSilenceNeverPaysForGoodsThatWereAlreadyLateWhenLost() public {
        bytes32 key = fundWithTerm(3, 5 days, true);
        releaseOrigin(key, 2_000_000_000);
        vm.warp(policy.deliveryBy + 1 days);
        reviewLoss(key, policy.lossEvidenceHash, uint64(vm.getBlockTimestamp()));
        assertFalse(escrow.getTrade(key).silenceCounts);
    }

    function testLossReviewNeedsASignedRemedyItsDocumentsAndDeliveryFirst() public {
        bytes32 key = fundWithTerm(3, 5 days, true);
        uint64 nowAt = uint64(vm.getBlockTimestamp());
        vm.prank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowTypes.InvalidOrderState.selector);
        escrow.openLossReview(key, policy.lossEvidenceHash, LOSS, NOTICE, nowAt, true);
        vm.warp(nowAt + 1 days);
        releaseOrigin(key, 2_000_000_000);
        vm.startPrank(escrow.ORACLE());
        bytes4 wrong = OrderEscrowTypes.InvalidOrderEvidence.selector;
        vm.expectRevert(wrong);
        escrow.openLossReview(key, policy.destinationEvidenceHash, LOSS, NOTICE, uint64(vm.getBlockTimestamp()), true);
        vm.expectRevert(wrong);
        escrow.openLossReview(key, policy.lossEvidenceHash, bytes32(0), NOTICE, uint64(vm.getBlockTimestamp()), true);
        vm.expectRevert(wrong);
        escrow.openLossReview(key, policy.lossEvidenceHash, LOSS, bytes32(0), uint64(vm.getBlockTimestamp()), true);
        // Lost before the goods were delivered: the supplier still carried the risk.
        vm.expectRevert(wrong);
        escrow.openLossReview(key, policy.lossEvidenceHash, LOSS, NOTICE, nowAt, true);
        vm.expectRevert(wrong);
        escrow.openLossReview(key, policy.lossEvidenceHash, LOSS, NOTICE, uint64(vm.getBlockTimestamp() + 1), true);
        vm.stopPrank();
        vm.expectRevert(OrderEscrowFundingHarness.EnrollmentNotApproved.selector);
        escrow.openLossReview(key, policy.lossEvidenceHash, LOSS, NOTICE, uint64(vm.getBlockTimestamp()), true);
    }

    function testNoLossReviewWithoutASignedRemedy() public {
        bytes32 without = fundWithTerm(3, 0, true);
        releaseOrigin(without, 2_000_000_000);
        vm.prank(escrow.ORACLE());
        vm.expectRevert(OrderEscrowTypes.InvalidOrderEvidence.selector);
        escrow.openLossReview(without, bytes32(0), LOSS, NOTICE, uint64(vm.getBlockTimestamp()), true);
    }
}
