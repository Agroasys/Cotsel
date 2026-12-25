// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowFunding} from "cotsel-contracts/OrderEscrowFunding.sol";
import {OrderEscrowV2} from "cotsel-contracts/OrderEscrowV2.sol";
import {OrderEscrowLifecycle} from "cotsel-contracts/OrderEscrowLifecycle.sol";
import {OrderSettlementPolicy} from "cotsel-contracts/OrderSettlementPolicy.sol";
import {AgroasysEscrow} from "cotsel-contracts/AgroasysEscrow.sol";
import {EscrowRecoveryRegistry} from "cotsel-contracts/EscrowRecoveryRegistry.sol";
import {OrderEscrowFixture} from "./support/OrderEscrowFixture.sol";

contract OrderEscrowCandidateTest is OrderEscrowFixture {
    function testConcreteEscrowUsesExistingRolesAndRetiresSupersededEnrollment() public {
        OrderEscrowV2 candidate = deployCandidate();
        uint64 approvalDeadline = uint64(vm.getBlockTimestamp() + 1 hours);
        vm.expectRevert(OrderEscrowV2.UnauthorizedRelayer.selector);
        candidate.approveEnrollment(agreement, approvalDeadline);

        address relayer = escrow.RELAYER();
        vm.prank(relayer);
        candidate.approveEnrollment(agreement, approvalDeadline);
        bytes32 key = candidate.orderKey(agreement.orderId);
        bytes32 digest = candidate.fundingDigest(agreement);
        vm.prank(relayer);
        candidate.retireEnrollment(key, agreement.revision, digest);
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowV2.EnrollmentNotApproved.selector);
        candidate.approveEnrollment(agreement, approvalDeadline);

        agreement.revision++;
        vm.prank(relayer);
        candidate.approveEnrollment(agreement, approvalDeadline);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(candidate.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(candidate));
        vm.prank(relayer);
        candidate.fundOrder(agreement, policy, buyerSig, supplierSig, authorization);
        assertEq(candidate.getTrade(key).revision, agreement.revision);
        assertEq(candidate.totalProtected(), TOTAL);
        assertEq(token.balanceOf(address(candidate)), TOTAL);

        vm.expectRevert(OrderEscrowV2.UnauthorizedOracle.selector);
        candidate.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        vm.prank(escrow.ORACLE());
        candidate.releaseOrigin(
            key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, uint64(vm.getBlockTimestamp())
        );
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche);
    }

    function testConcreteEnrollmentRequiresFreshApprovalAfterGlobalRecovery() public {
        OrderEscrowV2 candidate = deployCandidate();
        uint64 approvalDeadline = uint64(vm.getBlockTimestamp() + 1 hours);
        address relayer = escrow.RELAYER();
        address adminOne = escrow.ADMIN_ONE();
        address adminTwo = escrow.ADMIN_TWO();
        vm.prank(relayer);
        candidate.approveEnrollment(agreement, approvalDeadline);

        vm.prank(adminOne);
        candidate.pause();
        EscrowRecoveryRegistry registry = candidate.recoveryRegistry();
        vm.prank(adminOne);
        uint256 nonce = registry.proposeUnpause(0, 0, keccak256("reviewed outage"));
        bytes32 proposalHash = registry.proposalHash();
        vm.prank(adminTwo);
        registry.approveUnpause(nonce, proposalHash);
        assertFalse(candidate.globallyPaused());

        (bytes memory buyerSig, bytes memory supplierSig) = signed(candidate.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(candidate));
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowV2.EnrollmentNotApproved.selector);
        candidate.fundOrder(agreement, policy, buyerSig, supplierSig, authorization);
        assertEq(token.balanceOf(address(candidate)), 0);

        vm.startPrank(relayer);
        candidate.approveEnrollment(agreement, approvalDeadline);
        candidate.fundOrder(agreement, policy, buyerSig, supplierSig, authorization);
        vm.stopPrank();
        assertEq(candidate.totalProtected(), TOTAL);
    }

    /// @dev The first way back after a lost Oracle or relayer. It changes no term of the order.
    function testReplacedOracleAndRelayerPayAnEarnedOrder() public {
        OrderSettlementPolicy.Limits memory limits = exampleLimits();
        limits.permitsDeemedAcceptance = true;
        policy.allowsDeemedAcceptance = true;
        agreement.policyHash = OrderSettlementPolicy.hash(policy);
        OrderEscrowV2 candidate = deployCandidate(limits);
        AgroasysEscrow roles = AgroasysEscrow(address(candidate.governanceSource()));
        bytes32 key = _inspecting(candidate);
        vm.warp(candidate.getTrade(key).inspectionEndsAt);

        address relayer = escrow.RELAYER();
        address adminOne = escrow.ADMIN_ONE();
        address adminTwo = escrow.ADMIN_TWO();
        vm.prank(adminOne);
        roles.disableOracleEmergency();
        vm.prank(relayer);
        vm.expectRevert(OrderEscrowLifecycle.InvalidAcceptance.selector);
        candidate.releaseAfterInspectionExpiry(key);

        vm.prank(adminOne);
        uint256 oracleUpdate = roles.proposeOracleUpdate(address(0x8000));
        vm.startPrank(adminTwo);
        roles.approveOracleUpdate(oracleUpdate);
        roles.executeOracleUpdate(oracleUpdate);
        vm.stopPrank();
        assertTrue(roles.oracleActive());

        address newRelayer = address(0x9000);
        vm.prank(adminOne);
        uint256 change = roles.proposeAdminChange(AgroasysEscrow.AdminChangeKind.RELAYER_ADD, address(0), newRelayer, 0);
        vm.prank(adminTwo);
        roles.approveAdminChange(change);
        vm.warp(vm.getBlockTimestamp() + 24 hours);
        vm.prank(adminTwo);
        roles.executeAdminChange(change);
        vm.prank(newRelayer);
        candidate.releaseAfterInspectionExpiry(key);
        assertEq(token.balanceOf(agreement.supplier), agreement.firstTranche + agreement.finalTranche);
        assertEq(candidate.totalProtected(), 0);
    }

    function _inspecting(OrderEscrowV2 candidate) private returns (bytes32 key) {
        key = candidate.orderKey(agreement.orderId);
        (bytes memory buyerSig, bytes memory supplierSig) = signed(candidate.fundingDigest(agreement));
        OrderEscrowFunding.TokenAuthorization memory authorization = tokenAuthorization(address(candidate));
        vm.startPrank(escrow.RELAYER());
        candidate.approveEnrollment(agreement, uint64(vm.getBlockTimestamp() + 1 hours));
        candidate.fundOrder(agreement, policy, buyerSig, supplierSig, authorization);
        vm.stopPrank();
        uint64 at = uint64(vm.getBlockTimestamp());
        vm.startPrank(escrow.ORACLE());
        candidate.releaseOrigin(key, policy.originEvidenceHash, keccak256("custody"), 2_000_000_000, at);
        candidate.confirmDispatch(key, keccak256("dispatch"), at);
        candidate.openInspection(
            key, policy.destinationEvidenceHash, keccak256("delivery"), keccak256("notice"), 2_000_000_000, at, true
        );
        vm.stopPrank();
    }
}
