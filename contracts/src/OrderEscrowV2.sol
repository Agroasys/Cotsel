// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowFunding} from "./OrderEscrowFunding.sol";
import {OrderEscrowLifecycle} from "./OrderEscrowLifecycle.sol";
import {OrderEscrowLossReview} from "./OrderEscrowLossReview.sol";
import {EscrowRecoveryRegistry} from "./EscrowRecoveryRegistry.sol";
import {OrderSettlementPolicy} from "./OrderSettlementPolicy.sol";

interface ICotselGovernanceSource {
    function isAdmin(address actor) external view returns (bool);
    function isRelayer(address actor) external view returns (bool);
    function oracleAddress() external view returns (address);
    function oracleActive() external view returns (bool);
    function governanceEpoch() external view returns (uint256);
    function governanceApprovals() external view returns (uint256);
    function treasuryAddress() external view returns (address);
    function usdcToken() external view returns (address);
    function treasuryPayoutAddress() external view returns (address);
}

/// @notice Prospective order escrow with one funded identity and two ordinary releases.
/// @dev The immutable role source supplies current Cotsel governance and custody roles. This escrow
///      owns its own funds, order state, protection generations and approval records.
contract OrderEscrowV2 is OrderEscrowLossReview {
    error InvalidGovernanceSource();
    error UnauthorizedOracle();
    error UnauthorizedRelayer();
    error EnrollmentNotApproved();

    struct EnrollmentApproval {
        uint64 revision;
        uint64 expiresAt;
        uint256 governanceEpoch;
        uint256 protectionGeneration;
        bytes32 digest;
        bool retired;
    }

    uint256 public constant PROTOCOL_VERSION = 2;
    ICotselGovernanceSource public immutable governanceSource;
    uint64 public immutable maxFundingApprovalLifetime;
    mapping(bytes32 => EnrollmentApproval) public enrollmentApprovals;

    event EnrollmentApproved(bytes32 indexed key, uint64 indexed revision, bytes32 digest, uint64 expiresAt);
    event EnrollmentRetired(bytes32 indexed key, uint64 indexed revision, bytes32 digest);

    constructor(
        address asset_,
        bytes32 namespace_,
        ICotselGovernanceSource governanceSource_,
        uint64 maxFundingApprovalLifetime_,
        OrderSettlementPolicy.Limits memory limits,
        EscrowRecoveryRegistry.Policy memory recoveryPolicy
    ) OrderEscrowFunding(asset_, namespace_, limits) OrderEscrowLifecycle(recoveryPolicy) {
        if (
            address(governanceSource_).code.length == 0 || governanceSource_.governanceApprovals() < 2
                || governanceSource_.usdcToken() != asset_ || maxFundingApprovalLifetime_ == 0
        ) revert InvalidGovernanceSource();
        governanceSource = governanceSource_;
        maxFundingApprovalLifetime = maxFundingApprovalLifetime_;
    }

    function approveEnrollment(Agreement calldata agreement, uint64 expiresAt) external {
        _requireOrderRelayer();
        if (globallyPaused) revert RestrictedOrderAction();
        bytes32 key = orderKey(agreement.orderId);
        if (fundedAgreement[key] != bytes32(0)) revert OrderAlreadyFunded();
        bytes32 digest = fundingDigest(agreement);
        EnrollmentApproval storage prior = enrollmentApprovals[key];
        if (
            agreement.orderId == bytes32(0) || agreement.revision == 0 || expiresAt <= block.timestamp
                || expiresAt - block.timestamp > maxFundingApprovalLifetime || agreement.revision < prior.revision
                || (agreement.revision == prior.revision && (prior.retired || prior.digest != digest))
        ) revert EnrollmentNotApproved();

        enrollmentApprovals[key] = EnrollmentApproval({
            revision: agreement.revision,
            expiresAt: expiresAt,
            governanceEpoch: governanceEpoch(),
            protectionGeneration: _globalProtectionGeneration(),
            digest: digest,
            retired: false
        });
        emit EnrollmentApproved(key, agreement.revision, digest, expiresAt);
    }

    function retireEnrollment(bytes32 key, uint64 revision, bytes32 expectedDigest) external {
        _requireOrderRelayer();
        if (fundedAgreement[key] != bytes32(0)) revert OrderAlreadyFunded();
        EnrollmentApproval storage approval = enrollmentApprovals[key];
        if (revision == 0 || approval.retired || approval.revision != revision || approval.digest != expectedDigest) {
            revert EnrollmentNotApproved();
        }
        approval.retired = true;
        emit EnrollmentRetired(key, revision, expectedDigest);
    }

    function fundOrder(
        Agreement calldata agreement,
        OrderSettlementPolicy.Terms calldata policy,
        bytes calldata buyerSignature,
        bytes calldata supplierSignature,
        TokenAuthorization calldata tokenAuthorization
    ) external returns (bytes32 key) {
        return _enrollOrder(agreement, policy, buyerSignature, supplierSignature, tokenAuthorization);
    }

    function isAdmin(address actor) public view override returns (bool) {
        return governanceSource.isAdmin(actor);
    }

    function governanceEpoch() public view override returns (uint256) {
        return governanceSource.governanceEpoch();
    }

    function treasuryPayoutAddress() public view override returns (address) {
        return governanceSource.treasuryPayoutAddress();
    }

    function _orderGovernanceApprovals() internal view override returns (uint256) {
        return governanceSource.governanceApprovals();
    }

    function _isTreasuryExecutor(address actor) internal view override returns (bool) {
        return actor == governanceSource.treasuryAddress();
    }

    function _orderOracleAvailable() internal view override returns (bool) {
        return governanceSource.oracleActive();
    }

    function _requireOrderOracle() internal view override {
        if (msg.sender != governanceSource.oracleAddress() || !_orderOracleAvailable()) revert UnauthorizedOracle();
    }

    function _requireOrderRelayer() internal view override {
        if (!governanceSource.isRelayer(msg.sender)) revert UnauthorizedRelayer();
    }

    function _requireCurrentFundingApproval(bytes32 key, uint64 revision, bytes32 digest) internal view override {
        _requireOrderRelayer();
        EnrollmentApproval storage approval = enrollmentApprovals[key];
        if (
            approval.revision != revision || approval.digest != digest || approval.retired
                || approval.expiresAt <= block.timestamp || approval.governanceEpoch != governanceEpoch()
                || approval.protectionGeneration != _globalProtectionGeneration()
        ) revert EnrollmentNotApproved();
    }
}
