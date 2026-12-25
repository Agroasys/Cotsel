// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";

contract OrderSettlementPolicyTest is Test {
    function testPolicyMatchesEthersTypedDataVector() public pure {
        // ethers 6.17.0 TypedDataEncoder.hashStruct with the same synthetic terms.
        assertEq(
            OrderSettlementPolicy.hash(exampleTerms()),
            0x06c972564e4925ac1aa146406821827903fc80e5b30836ad714bb6aafdb81888
        );
    }

    /// @dev The same vectors are checked in the SDK and in the marketplace, so one policy has one hash.
    function testDeliveryPolicyMatchesEthersTypedDataVector() public pure {
        assertEq(
            OrderSettlementPolicy.hash(deliveryTerms(3)),
            0x7d3e484370b162ae776f0a6f9d81645b83166e4189a2adab777e6d8204a4ef35
        );
    }

    function testFuzz_DeliveryTermAndLossRemedyAreSigned(uint8 term, uint32 loss, bytes32 evidence) public pure {
        OrderSettlementPolicy.Terms memory terms = deliveryTerms(1);
        bytes32 first = OrderSettlementPolicy.hash(terms);
        vm.assume(term > 1 && loss != terms.lossReviewSeconds && evidence != terms.lossEvidenceHash);
        terms.deliveryTerm = term;
        assertNotEq(first, OrderSettlementPolicy.hash(terms));
        terms.deliveryTerm = 1;
        terms.lossReviewSeconds = loss;
        assertNotEq(first, OrderSettlementPolicy.hash(terms));
        terms.lossReviewSeconds = deliveryTerms(1).lossReviewSeconds;
        terms.lossEvidenceHash = evidence;
        assertNotEq(first, OrderSettlementPolicy.hash(terms));
    }

    function testAcceptsEachDeliveryTermWithOrWithoutALossReview() public view {
        for (uint8 term = 1; term <= 4; ++term) {
            OrderSettlementPolicy.Terms memory terms = deliveryTerms(term);
            this.validateTerms(terms, exampleLimits(), 1 days);
            terms.lossReviewSeconds = 0;
            terms.lossEvidenceHash = bytes32(0);
            this.validateTerms(terms, exampleLimits(), 1 days);
        }
    }

    function testRejectsAnUnknownTermOrAnIncompleteLossRemedy() public {
        OrderSettlementPolicy.Terms[6] memory wrong;
        for (uint256 index; index < wrong.length; ++index) {
            wrong[index] = deliveryTerms(1);
        }
        wrong[0].deliveryTerm = 5;
        // An earlier policy cannot carry a remedy that its hash does not contain.
        wrong[1].deliveryTerm = 0;
        wrong[2].lossEvidenceHash = bytes32(0);
        wrong[3].lossReviewSeconds = 0;
        wrong[4].lossReviewSeconds = exampleLimits().minInspectionSeconds - 1;
        wrong[5].lossReviewSeconds = exampleLimits().maxInspectionSeconds + 1;
        for (uint256 index; index < wrong.length; ++index) {
            vm.expectRevert(OrderSettlementPolicy.InvalidPolicy.selector);
            this.validateTerms(wrong[index], exampleLimits(), 1 days);
        }
    }

    function deliveryTerms(uint8 term) internal pure returns (OrderSettlementPolicy.Terms memory terms) {
        terms = exampleTerms();
        terms.deliveryTerm = term;
        terms.lossReviewSeconds = 5 days;
        terms.lossEvidenceHash = keccak256("loss requirements");
    }

    function testSignedPolicyAllowsLongLegitimateTransit() public pure {
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        OrderSettlementPolicy.validate(terms, exampleLimits(), 1 days);
        assertGt(terms.deliveryBy - terms.dispatchBy, 14 days);
    }

    function testRejectsLongStopThatCutsShortInspection() public {
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        terms.longStopAt = terms.deliveryBy + terms.inspectionSeconds - 1;
        vm.expectRevert(OrderSettlementPolicy.InvalidPolicy.selector);
        this.validateTerms(terms, exampleLimits(), 1 days);
    }

    function testRejectsDeemedAcceptanceInAnExplicitAcceptanceDeployment() public {
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        terms.allowsDeemedAcceptance = true;
        vm.expectRevert(OrderSettlementPolicy.InvalidPolicy.selector);
        this.validateTerms(terms, exampleLimits(), 1 days);
    }

    function testRejectsFundingExpiryAtExecutionTime() public {
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        vm.expectRevert(OrderSettlementPolicy.InvalidPolicy.selector);
        this.validateTerms(terms, exampleLimits(), terms.fundingExpiresAt);
    }

    function testFuzz_EndDateChangesPolicyCommitment(uint32 later) public pure {
        later = uint32(bound(later, 1, 180 days));
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        bytes32 first = OrderSettlementPolicy.hash(terms);
        terms.longStopAt += later;
        assertNotEq(first, OrderSettlementPolicy.hash(terms));
    }

    function testFuzz_EvidenceChangesPolicyCommitment(bytes32 evidence) public pure {
        OrderSettlementPolicy.Terms memory terms = exampleTerms();
        vm.assume(evidence != terms.destinationEvidenceHash);
        bytes32 first = OrderSettlementPolicy.hash(terms);
        terms.destinationEvidenceHash = evidence;
        assertNotEq(first, OrderSettlementPolicy.hash(terms));
    }

    function validateTerms(
        OrderSettlementPolicy.Terms memory terms,
        OrderSettlementPolicy.Limits memory limits,
        uint256 nowAt
    ) external pure {
        OrderSettlementPolicy.validate(terms, limits, nowAt);
    }

    function exampleTerms() internal pure returns (OrderSettlementPolicy.Terms memory) {
        // Synthetic policy only. No production corridor bounds are encoded here.
        return OrderSettlementPolicy.Terms({
            fundingExpiresAt: 4 days,
            originHandoverBy: 7 days,
            dispatchBy: 9 days,
            deliveryBy: 49 days,
            longStopAt: 63 days,
            minimumNetGrams: 2_000_000_000,
            maximumNetGrams: 2_000_000_000,
            inspectionSeconds: 72 hours,
            cureSeconds: 5 days,
            allowsDeemedAcceptance: false,
            reinspectionSeconds: 0,
            allowsOriginRefund: false,
            feesKeptBeforeOrigin: 0,
            deliveryTerm: 0,
            lossReviewSeconds: 0,
            originEvidenceHash: keccak256("origin requirements"),
            destinationEvidenceHash: keccak256("destination requirements"),
            lossEvidenceHash: bytes32(0)
        });
    }

    function exampleLimits() internal pure returns (OrderSettlementPolicy.Limits memory) {
        return OrderSettlementPolicy.Limits({
            maxFundingLeadSeconds: 10 days,
            maxTradeSeconds: 90 days,
            minInspectionSeconds: 24 hours,
            maxInspectionSeconds: 7 days,
            maxCureSeconds: 10 days,
            permitsDeemedAcceptance: false,
            permitsOriginRefund: false
        });
    }
}
