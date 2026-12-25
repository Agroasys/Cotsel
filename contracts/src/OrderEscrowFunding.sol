// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IUSDCReceiveWithAuthorization} from "./AgroasysEscrow.sol";
import {LaunchSettlementSchedule} from "./LaunchSettlementSchedule.sol";
import {OrderEscrowSignatures} from "./OrderEscrowSignatures.sol";
import {OrderSettlementPolicy} from "./OrderSettlementPolicy.sol";

/// @dev Prospective order funding base. The concrete escrow supplies the current-revision check,
///      enrollment authorization and the lifecycle for the funds it receives.
abstract contract OrderEscrowFunding is OrderEscrowSignatures, ReentrancyGuard {
    error InvalidFundingTerms();
    error InvalidFundingConsent();
    error OrderAlreadyFunded();
    error FundingBalanceMismatch();

    bytes32 private constant ORDER_KEY_TYPEHASH =
        keccak256("CotselOrderIdentity(bytes32 marketplaceNamespace,bytes32 orderId)");
    bytes32 private constant FUNDING_TYPEHASH = keccak256(
        "OrderFunding(bytes32 orderKey,uint64 revision,address asset,address buyer,address supplier,bytes32 ricardianHash,"
        "bytes32 policyHash,uint256 total,uint256 logisticsFee,uint256 platformFees,uint256 firstTranche,uint256 finalTranche)"
    );

    struct Agreement {
        bytes32 orderId;
        uint64 revision;
        address buyer;
        address supplier;
        bytes32 ricardianHash;
        bytes32 policyHash;
        uint256 total;
        uint256 logisticsFee;
        uint256 platformFees;
        uint256 firstTranche;
        uint256 finalTranche;
    }

    struct TokenAuthorization {
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    IERC20 public immutable asset;
    bytes32 public immutable marketplaceNamespace;
    OrderSettlementPolicy.Limits private policyLimits;
    mapping(bytes32 orderKey => bytes32 agreementDigest) public fundedAgreement;

    constructor(address asset_, bytes32 marketplaceNamespace_, OrderSettlementPolicy.Limits memory limits) {
        if (asset_.code.length == 0 || marketplaceNamespace_ == bytes32(0)) revert InvalidFundingTerms();
        asset = IERC20(asset_);
        marketplaceNamespace = marketplaceNamespace_;
        policyLimits = limits;
    }

    function orderKey(bytes32 orderId) public view returns (bytes32) {
        return keccak256(abi.encode(ORDER_KEY_TYPEHASH, marketplaceNamespace, orderId));
    }

    function fundingDigest(Agreement calldata agreement) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    FUNDING_TYPEHASH,
                    orderKey(agreement.orderId),
                    agreement.revision,
                    address(asset),
                    agreement.buyer,
                    agreement.supplier,
                    agreement.ricardianHash,
                    agreement.policyHash,
                    agreement.total,
                    agreement.logisticsFee,
                    agreement.platformFees,
                    agreement.firstTranche,
                    agreement.finalTranche
                )
            )
        );
    }

    function _fundOrderAgreement(
        Agreement calldata agreement,
        OrderSettlementPolicy.Terms calldata policy,
        bytes calldata buyerSignature,
        bytes calldata supplierSignature,
        TokenAuthorization calldata tokenAuthorization
    ) internal nonReentrant returns (bytes32 key, bytes32 digest) {
        key = orderKey(agreement.orderId);
        if (fundedAgreement[key] != bytes32(0)) revert OrderAlreadyFunded();
        if (
            agreement.orderId == bytes32(0) || agreement.revision == 0 || agreement.buyer == address(0)
                || agreement.supplier == address(0) || agreement.buyer == agreement.supplier
                || agreement.ricardianHash == bytes32(0) || agreement.policyHash != OrderSettlementPolicy.hash(policy)
                || agreement.firstTranche == 0 || agreement.finalTranche == 0
                || agreement.total
                    != agreement.firstTranche + agreement.finalTranche + agreement.logisticsFee + agreement.platformFees
                || policy.feesKeptBeforeOrigin > agreement.logisticsFee + agreement.platformFees
                || agreement.logisticsFee % LaunchSettlementSchedule.USDC_BASE_UNITS_PER_CENT != 0
                || policy.feesKeptBeforeOrigin % LaunchSettlementSchedule.USDC_BASE_UNITS_PER_CENT != 0
                || !LaunchSettlementSchedule.isValid(
                    agreement.platformFees, agreement.firstTranche, agreement.finalTranche
                )
        ) revert InvalidFundingTerms();

        OrderSettlementPolicy.validate(policy, policyLimits, block.timestamp);
        digest = fundingDigest(agreement);
        _requireCurrentFundingApproval(key, agreement.revision, digest);
        // The token authorization names this agreement, so it cannot fund another one.
        if (
            tokenAuthorization.nonce != digest || !_consented(agreement.buyer, digest, buyerSignature)
                || !_consented(agreement.supplier, digest, supplierSignature)
        ) revert InvalidFundingConsent();

        // Reserve the canonical order before moving funds. A failed token call rolls back the reservation.
        fundedAgreement[key] = digest;
        uint256 balanceBefore = asset.balanceOf(address(this));
        IUSDCReceiveWithAuthorization(address(asset))
            .receiveWithAuthorization(
                agreement.buyer,
                address(this),
                agreement.total,
                tokenAuthorization.validAfter,
                tokenAuthorization.validBefore,
                tokenAuthorization.nonce,
                tokenAuthorization.v,
                tokenAuthorization.r,
                tokenAuthorization.s
            );
        if (asset.balanceOf(address(this)) != balanceBefore + agreement.total) revert FundingBalanceMismatch();
    }

    /// @dev Authenticate the enrollment caller and reject retired or superseded order revisions.
    function _requireCurrentFundingApproval(bytes32 key, uint64 revision, bytes32 digest) internal view virtual;
}
