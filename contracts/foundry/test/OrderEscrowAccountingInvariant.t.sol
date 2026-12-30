// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {StdInvariant, Test} from "forge-std/Test.sol";
import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {MockUSDC} from "cotsel-contracts/MockUSDC.sol";
import {OrderEscrowFundingHarness} from "./support/OrderEscrowFixture.sol";

contract OrderEscrowAccountingHandler is Test {
    uint256 internal constant BUYER_KEY = 0x901;
    uint256 internal constant FIRST_SUPPLIER_KEY = 0x902;
    uint256 internal constant SECOND_SUPPLIER_KEY = 0x903;
    uint256 internal constant FIRST = 59_500_000;
    uint256 internal constant FINAL = 40_000_000;
    uint256 internal constant FEES = 13_000_000;
    uint256 internal constant FUNDED = 112_500_000;
    uint64 internal constant FEES_KEPT = 3_000_000;

    MockUSDC public immutable token;
    OrderEscrowFundingHarness public immutable escrow;
    address public immutable buyer;

    bytes32[2] private keys;
    address[2] private suppliers;
    uint256[2] private remaining;
    uint256[2] private supplierPaid;
    uint256 public refunded;
    uint256 public feesEarned;
    uint256 public feesWithdrawn;
    uint256 private batchNumber;

    constructor() {
        token = new MockUSDC();
        escrow = new OrderEscrowFundingHarness(
            address(token),
            keccak256("synthetic invariant orders"),
            OrderSettlementPolicy.Limits(10 days, 90 days, 1 days, 7 days, 10 days, false, false)
        );
        buyer = vm.addr(BUYER_KEY);
        token.mint(buyer, 2 * FUNDED);
        _fund(0, FIRST_SUPPLIER_KEY);
        _fund(1, SECOND_SUPPLIER_KEY);
    }

    function advanceOrder(uint8 selected, bool dispute, uint256 proposedRefund) external {
        uint256 index = selected % keys.length;
        bytes32 key = keys[index];
        if (remaining[index] == FUNDED && dispute) {
            // Ends the order before the origin release, under the signed fee term.
            uint256 award = bound(proposedRefund, 0, FIRST + FINAL);
            uint256 refund = FUNDED - FEES_KEPT - award;
            vm.prank(suppliers[index]);
            escrow.protectDispute(key, keccak256("contested before origin"));
            vm.prank(escrow.ADMIN_ONE());
            uint256 early = escrow.proposeResolution(key, award, refund, keccak256("early remedy"));
            vm.prank(escrow.ADMIN_TWO());
            escrow.approveResolution(early);
            remaining[index] = 0;
            supplierPaid[index] += award;
            refunded += refund;
            feesEarned += FEES_KEPT;
        } else if (remaining[index] == FUNDED) {
            vm.prank(escrow.ORACLE());
            escrow.releaseOrigin(
                key,
                keccak256("origin policy"),
                keccak256("origin custody verified"),
                2_000_000_000,
                uint64(vm.getBlockTimestamp())
            );
            remaining[index] = FINAL;
            supplierPaid[index] = FIRST;
            feesEarned += FEES;
        } else if (remaining[index] == FINAL) {
            uint256 buyerRefund;
            if (dispute) {
                buyerRefund = bound(proposedRefund, 0, FINAL);
                vm.prank(buyer);
                escrow.protectDispute(key, keccak256("material discrepancy"));
                vm.prank(escrow.ADMIN_ONE());
                uint256 proposal =
                    escrow.proposeResolution(key, FINAL - buyerRefund, buyerRefund, keccak256("evidence of remedy"));
                vm.prank(escrow.ADMIN_TWO());
                escrow.approveResolution(proposal);
            } else {
                vm.startPrank(escrow.ORACLE());
                escrow.confirmDispatch(key, keccak256("dispatch evidence"), uint64(vm.getBlockTimestamp()));
                escrow.openInspection(
                    key,
                    keccak256("destination policy"),
                    keccak256("delivery evidence"),
                    keccak256("notice evidence"),
                    2_000_000_000,
                    uint64(vm.getBlockTimestamp()),
                    true
                );
                vm.stopPrank();
                uint64 expiresAt = uint64(vm.getBlockTimestamp() + 1 hours);
                bytes memory signature = _signature(BUYER_KEY, escrow.acceptanceDigest(key, expiresAt));
                vm.prank(escrow.RELAYER());
                escrow.releaseAfterAcceptance(key, expiresAt, signature);
            }
            remaining[index] = 0;
            supplierPaid[index] += FINAL - buyerRefund;
            refunded += buyerRefund;
        }
    }

    function sweepFees(uint256 proposedAmount) external {
        uint256 available = feesEarned - feesWithdrawn;
        if (available == 0) return;
        uint256 amount = bound(proposedAmount, 1, available);
        address receiver = escrow.TREASURY_RECEIVER();
        vm.prank(escrow.TREASURY());
        escrow.claimTreasuryExact(bytes32(++batchNumber), amount, receiver, vm.getBlockTimestamp() + 1 hours);
        feesWithdrawn += amount;
    }

    function assertAccountingMatchesModel() external view {
        for (uint256 index; index < keys.length; ++index) {
            assertEq(escrow.getTrade(keys[index]).remaining, remaining[index]);
            assertEq(token.balanceOf(suppliers[index]), supplierPaid[index]);
        }
        assertEq(token.balanceOf(buyer), refunded);
        assertEq(token.balanceOf(escrow.TREASURY_RECEIVER()), feesWithdrawn);
        assertEq(escrow.totalProtected(), remaining[0] + remaining[1]);
        assertEq(escrow.treasuryAccrued(), feesEarned - feesWithdrawn);
        assertEq(token.balanceOf(address(escrow)), escrow.totalProtected() + escrow.treasuryAccrued());
        assertEq(
            token.balanceOf(address(escrow)) + supplierPaid[0] + supplierPaid[1] + refunded + feesWithdrawn, 2 * FUNDED
        );
    }

    function _fund(uint256 index, uint256 supplierKey) private {
        OrderSettlementPolicy.Terms memory policy = OrderSettlementPolicy.Terms({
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
            feesKeptBeforeOrigin: FEES_KEPT,
            deliveryTerm: 0,
            lossReviewSeconds: 0,
            originEvidenceHash: keccak256("origin policy"),
            destinationEvidenceHash: keccak256("destination policy"),
            lossEvidenceHash: bytes32(0)
        });
        bytes32 orderId = bytes32(index + 1);
        suppliers[index] = vm.addr(supplierKey);
        OrderEscrowFunding.Agreement memory agreement = OrderEscrowFunding.Agreement({
            orderId: orderId,
            revision: 1,
            buyer: buyer,
            supplier: suppliers[index],
            ricardianHash: keccak256(abi.encode("local agreement", orderId)),
            policyHash: OrderSettlementPolicy.hash(policy),
            total: FUNDED,
            logisticsFee: 8_000_000,
            platformFees: 5_000_000,
            firstTranche: FIRST,
            finalTranche: FINAL
        });

        bytes32 orderKey = escrow.orderKey(orderId);
        bytes32 fundingDigest = escrow.fundingDigest(agreement);
        escrow.approve(orderKey, fundingDigest);
        escrow.fund(
            agreement,
            policy,
            _signature(BUYER_KEY, fundingDigest),
            _signature(supplierKey, fundingDigest),
            _tokenAuth(fundingDigest)
        );
        keys[index] = orderKey;
        remaining[index] = FUNDED;
    }

    function _signature(uint256 signer, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signer, digest);
        return abi.encodePacked(r, s, v);
    }

    function _tokenAuth(bytes32 nonce) private view returns (OrderEscrowFunding.TokenAuthorization memory auth) {
        auth.validBefore = 2 days;
        auth.nonce = nonce;
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Mock USDC"),
                keccak256("2"),
                block.chainid,
                address(token)
            )
        );
        bytes32 payload = keccak256(
            abi.encode(
                keccak256(
                    "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
                ),
                buyer,
                address(escrow),
                FUNDED,
                auth.validAfter,
                auth.validBefore,
                auth.nonce
            )
        );
        (auth.v, auth.r, auth.s) = vm.sign(BUYER_KEY, keccak256(abi.encodePacked("\x19\x01", domain, payload)));
    }
}

contract OrderEscrowAccountingInvariant is StdInvariant, Test {
    OrderEscrowAccountingHandler private handler;

    function setUp() public {
        vm.warp(1 days);
        handler = new OrderEscrowAccountingHandler();
        bytes4[] memory selectors = new bytes4[](2);
        selectors[0] = handler.advanceOrder.selector;
        selectors[1] = handler.sweepFees.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_FundsConservedAcrossOrdersAndTreasurySweeps() public view {
        handler.assertAccountingMatchesModel();
    }
}
