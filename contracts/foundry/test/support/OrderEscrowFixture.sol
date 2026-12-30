// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderEscrowV2, ICotselGovernanceSource} from "cotsel-contracts/OrderEscrowV2.sol";
import {AgroasysEscrow} from "cotsel-contracts/AgroasysEscrow.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderEscrowLossReview} from "cotsel-contracts/OrderEscrowLossReview.sol";
import {OrderEscrowTypes} from "cotsel-contracts/OrderEscrowTypes.sol";
import {EscrowRecoveryRegistry} from "cotsel-contracts/EscrowRecoveryRegistry.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {MockUSDC} from "cotsel-contracts/MockUSDC.sol";

contract OrderEscrowFundingHarness is OrderEscrowLossReview {
    error EnrollmentNotApproved();

    address private immutable enrollmentOperator;
    address public constant ORACLE = address(0x1000);
    address public constant RELAYER = address(0x2000);
    address public constant ADMIN_ONE = address(0x3000);
    address public constant ADMIN_TWO = address(0x4000);
    address public constant TREASURY = address(0x5000);
    address public constant TREASURY_RECEIVER = address(0x6000);
    uint256 private currentGovernanceEpoch;
    bool private oracleStopped;
    mapping(bytes32 => bytes32) private approval;

    constructor(address token, bytes32 namespace, OrderSettlementPolicy.Limits memory limits)
        OrderEscrowFunding(token, namespace, limits)
        OrderEscrowLifecycle(EscrowRecoveryRegistry.Policy(1 days, 1 hours, keccak256("synthetic recovery policy")))
    {
        enrollmentOperator = msg.sender;
    }

    function approve(bytes32 key, bytes32 digest) external {
        if (msg.sender != enrollmentOperator) revert EnrollmentNotApproved();
        approval[key] = digest;
    }

    function fund(
        Agreement calldata agreement,
        OrderSettlementPolicy.Terms calldata policy,
        bytes calldata buyerSignature,
        bytes calldata supplierSignature,
        TokenAuthorization calldata tokenAuthorization
    ) external returns (bytes32 key, bytes32 digest) {
        key = _enrollOrder(agreement, policy, buyerSignature, supplierSignature, tokenAuthorization);
        digest = fundedAgreement[key];
    }

    function advanceGovernanceForTesting() external {
        if (msg.sender != enrollmentOperator) revert EnrollmentNotApproved();
        currentGovernanceEpoch++;
    }

    function stopOracleForTesting() external {
        if (msg.sender != enrollmentOperator) revert EnrollmentNotApproved();
        oracleStopped = true;
    }

    function isAdmin(address actor) public pure override returns (bool) {
        return actor == ADMIN_ONE || actor == ADMIN_TWO;
    }

    function _orderGovernanceApprovals() internal pure override returns (uint256) {
        return 2;
    }

    function governanceEpoch() public view override returns (uint256) {
        return currentGovernanceEpoch;
    }

    function treasuryPayoutAddress() public pure override returns (address) {
        return TREASURY_RECEIVER;
    }

    function _isTreasuryExecutor(address actor) internal pure override returns (bool) {
        return actor == TREASURY;
    }

    function _orderOracleAvailable() internal view override returns (bool) {
        return !oracleStopped;
    }

    function _requireOrderOracle() internal view override {
        if (msg.sender != ORACLE) revert EnrollmentNotApproved();
    }

    function _requireOrderRelayer() internal view override {
        if (msg.sender != RELAYER) revert EnrollmentNotApproved();
    }

    function _requireCurrentFundingApproval(bytes32 key, uint64, bytes32 digest) internal view override {
        if (msg.sender != enrollmentOperator || approval[key] != digest) revert EnrollmentNotApproved();
    }
}

/// @dev One funded-order fixture shared by the harness and concrete escrow tests.
abstract contract OrderEscrowFixture is Test {
    uint256 internal constant BUYER_TEST_KEY = 0xa11ce;
    uint256 internal constant SUPPLIER_TEST_KEY = 0xb0b;
    uint256 internal constant TOTAL = 112_500_000;
    bytes32 internal constant NAMESPACE = keccak256("synthetic marketplace");
    bytes32 internal constant TOKEN_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant TOKEN_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    MockUSDC internal token;
    OrderEscrowFundingHarness internal escrow;
    OrderSettlementPolicy.Terms internal policy;
    OrderEscrowFunding.Agreement internal agreement;

    function setUp() public {
        vm.warp(1 days);
        token = new MockUSDC();
        escrow = new OrderEscrowFundingHarness(address(token), NAMESPACE, exampleLimits());
        policy = OrderSettlementPolicy.Terms({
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
        agreement = OrderEscrowFunding.Agreement({
            orderId: bytes32(uint256(1957)),
            revision: 1,
            buyer: vm.addr(BUYER_TEST_KEY),
            supplier: vm.addr(SUPPLIER_TEST_KEY),
            ricardianHash: keccak256("synthetic signed agreement"),
            policyHash: OrderSettlementPolicy.hash(policy),
            total: TOTAL,
            logisticsFee: 8_000_000,
            platformFees: 5_000_000,
            firstTranche: 59_500_000,
            finalTranche: 40_000_000
        });
        token.mint(agreement.buyer, 3 * TOTAL);
        escrow.approve(escrow.orderKey(agreement.orderId), escrow.fundingDigest(agreement));
    }

    function deployCandidate() internal returns (OrderEscrowV2) {
        return deployCandidate(exampleLimits());
    }

    function deployCandidate(OrderSettlementPolicy.Limits memory limits) internal returns (OrderEscrowV2) {
        EscrowRecoveryRegistry.Policy memory recovery =
            EscrowRecoveryRegistry.Policy(1 days, 1 hours, keccak256("local recovery policy"));
        address[] memory admins = new address[](3);
        admins[0] = escrow.ADMIN_ONE();
        admins[1] = escrow.ADMIN_TWO();
        admins[2] = address(0x7000);
        AgroasysEscrow roleSource = new AgroasysEscrow(
            address(token), escrow.ORACLE(), escrow.TREASURY(), escrow.RELAYER(), admins, 2, recovery
        );
        return new OrderEscrowV2(
            address(token), NAMESPACE, ICotselGovernanceSource(address(roleSource)), 2 hours, limits, recovery
        );
    }

    function fundOrder() internal returns (bytes32 key) {
        bytes32 digest = escrow.fundingDigest(agreement);
        escrow.approve(escrow.orderKey(agreement.orderId), digest);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(digest);
        (key,) = escrow.fund(agreement, policy, buyerSig, supplierSig, tokenAuthorization(address(escrow)));
    }

    function signed(bytes32 digest) internal pure returns (bytes memory, bytes memory) {
        (uint8 buyerV, bytes32 buyerR, bytes32 buyerS) = vm.sign(BUYER_TEST_KEY, digest);
        (uint8 supplierV, bytes32 supplierR, bytes32 supplierS) = vm.sign(SUPPLIER_TEST_KEY, digest);
        return (abi.encodePacked(buyerR, buyerS, buyerV), abi.encodePacked(supplierR, supplierS, supplierV));
    }

    function tokenAuthorization(address receiver)
        internal
        view
        returns (OrderEscrowFunding.TokenAuthorization memory authorization)
    {
        authorization.validBefore = 2 days;
        bytes32 nonce = OrderEscrowFunding(receiver).fundingDigest(agreement);
        authorization.nonce = nonce;
        bytes32 domain = keccak256(
            abi.encode(TOKEN_DOMAIN_TYPEHASH, keccak256("Mock USDC"), keccak256("2"), block.chainid, address(token))
        );
        bytes32 payload = keccak256(
            abi.encode(
                TOKEN_AUTHORIZATION_TYPEHASH,
                agreement.buyer,
                receiver,
                agreement.total,
                authorization.validAfter,
                authorization.validBefore,
                nonce
            )
        );
        (authorization.v, authorization.r, authorization.s) =
            vm.sign(BUYER_TEST_KEY, keccak256(abi.encodePacked("\x19\x01", domain, payload)));
    }

    function _unchanged() internal pure returns (OrderEscrowTypes.Replacement memory replacement) {}

    function _arrival(bytes32 evidence, uint64 grams, uint64 deliveredAt)
        internal
        view
        returns (OrderEscrowTypes.Replacement memory)
    {
        return OrderEscrowTypes.Replacement({
            kind: OrderEscrowTypes.ReplacementKind.Delivery,
            signedRequirements: policy.destinationEvidenceHash,
            evidence: evidence,
            notice: keccak256("notice of the correction"),
            verifiedNetGrams: grams,
            happenedAt: deliveredAt
        });
    }

    function _loss(bytes32 evidence, uint64 lostAt) internal view returns (OrderEscrowTypes.Replacement memory) {
        return OrderEscrowTypes.Replacement({
            kind: OrderEscrowTypes.ReplacementKind.Loss,
            signedRequirements: policy.lossEvidenceHash,
            evidence: evidence,
            notice: keccak256("notice of the correction"),
            verifiedNetGrams: 0,
            happenedAt: lostAt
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
