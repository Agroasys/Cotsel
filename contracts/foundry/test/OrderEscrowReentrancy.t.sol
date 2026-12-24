// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {OrderEscrowFixture, OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";

/// @dev A dishonest token. During the payment of one order it calls the escrow again.
contract ReenteringToken {
    mapping(address => uint256) public balanceOf;
    OrderEscrowFundingHarness public escrow;
    bytes public reentry;
    bool public paysNothing;

    function deploy(bytes32 namespace, OrderSettlementPolicy.Limits calldata limits) external {
        escrow = new OrderEscrowFundingHarness(address(this), namespace, limits);
    }

    function approve(bytes32 key, bytes32 digest) external {
        escrow.approve(key, digest);
    }

    function attack(bytes calldata call) external {
        reentry = call;
    }

    function payNothing() external {
        paysNothing = true;
    }

    function fund(bytes calldata call) external {
        _call(call);
    }

    function receiveWithAuthorization(
        address,
        address to,
        uint256 value,
        uint256,
        uint256,
        bytes32,
        uint8,
        bytes32,
        bytes32
    ) external {
        if (paysNothing) return;
        bytes memory call = reentry;
        if (call.length == 0) {
            balanceOf[to] += value;
            return;
        }
        // The inner order pays. The outer order counts the same balance and pays nothing.
        delete reentry;
        _call(call);
    }

    function _call(bytes memory call) private {
        (bool ok, bytes memory reason) = address(escrow).call(call);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(reason, 32), mload(reason))
            }
        }
    }
}

/// @dev Evidence for the static analysis finding on the balance check in `_fundOrderAgreement`.
contract OrderEscrowReentrancyTest is OrderEscrowFixture {
    ReenteringToken private dishonest;
    OrderEscrowFundingHarness private target;

    function prepare(uint256 orderId) private returns (bytes memory call, bytes32 key) {
        agreement.orderId = bytes32(orderId);
        bytes32 digest = target.fundingDigest(agreement);
        key = target.orderKey(agreement.orderId);
        dishonest.approve(key, digest);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(digest);
        OrderEscrowFunding.TokenAuthorization memory authorization;
        authorization.nonce = digest;
        call = abi.encodeCall(target.fund, (agreement, policy, buyerSig, supplierSig, authorization));
    }

    function start() private {
        dishonest = new ReenteringToken();
        dishonest.deploy(NAMESPACE, exampleLimits());
        target = dishonest.escrow();
    }

    function testOnePaymentCannotFundTwoOrders() public {
        start();
        (bytes memory first, bytes32 firstKey) = prepare(1);
        (bytes memory second, bytes32 secondKey) = prepare(2);
        dishonest.attack(second);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        dishonest.fund(first);
        assertEq(target.fundedAgreement(firstKey), bytes32(0));
        assertEq(target.fundedAgreement(secondKey), bytes32(0));
        assertEq(target.totalProtected(), 0);
    }

    function testMissingPaymentCannotFund() public {
        start();
        (bytes memory first, bytes32 firstKey) = prepare(1);
        dishonest.payNothing();
        vm.expectRevert(OrderEscrowFunding.FundingBalanceMismatch.selector);
        dishonest.fund(first);
        assertEq(target.fundedAgreement(firstKey), bytes32(0));
    }
}
