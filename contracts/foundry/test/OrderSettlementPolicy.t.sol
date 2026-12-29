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
            originEvidenceHash: keccak256("origin requirements"),
            destinationEvidenceHash: keccak256("destination requirements")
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
