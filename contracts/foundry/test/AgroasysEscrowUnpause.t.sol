// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {AgroasysEscrowFuzzBase} from "./AgroasysEscrowFuzzBase.sol";
import {AgroasysEscrow} from "../src/AgroasysEscrow.sol";

contract AgroasysEscrowUnpauseTest is AgroasysEscrowFuzzBase {
    function nonce() internal view returns (uint256 value) {
        value = recovery.unpauseProposal().proposalNonce;
    }

    function openRecovery() internal {
        vm.prank(admin1);
        recovery.proposeUnpause(uint8(AgroasysEscrow.PauseScope.CLAIMS), 0, keccak256("same incident"));
    }

    function testFuzz_ApprovalCannotCrossReplacement(uint8 replacements) public {
        replacements = uint8(bound(replacements, 1, 20));
        vm.prank(admin1);
        escrow.pauseClaims();
        openRecovery();
        uint256 reviewed = nonce();
        bytes32 reviewedHash = recovery.proposalHash();
        for (uint256 i; i < replacements; ++i) {
            uint256 current = nonce();
            bytes32 currentHash = recovery.proposalHash();
            vm.prank(admin1);
            recovery.cancelUnpauseProposal(current, currentHash);
            openRecovery();
        }
        vm.expectRevert(AgroasysEscrow.EscrowStaleGovernanceProposal.selector);
        vm.prank(admin2);
        recovery.approveUnpause(reviewed, reviewedHash);
        assertTrue(escrow.claimsPaused());
    }

    function testFuzz_ApprovalEnforcesLifetime(uint64 elapsed) public {
        elapsed = uint64(bound(elapsed, 0, 8 days));
        vm.prank(admin1);
        escrow.pauseClaims();
        openRecovery();
        uint256 reviewed = nonce();
        bytes32 reviewedHash = recovery.proposalHash();
        vm.warp(block.timestamp + elapsed);
        bool expired = elapsed > escrow.GOVERNANCE_PROPOSAL_TTL();
        if (expired) vm.expectRevert(AgroasysEscrow.EscrowProposalExpired.selector);
        vm.prank(admin2);
        recovery.approveUnpause(reviewed, reviewedHash);
        assertEq(escrow.claimsPaused(), expired);
    }

    function testFuzz_CancellationRequiresReviewedProposal(uint256 wrongNonce) public {
        vm.prank(admin1);
        escrow.pauseClaims();
        openRecovery();
        uint256 reviewed = nonce();
        bytes32 reviewedHash = recovery.proposalHash();
        vm.assume(wrongNonce != reviewed);
        vm.expectRevert(AgroasysEscrow.EscrowStaleGovernanceProposal.selector);
        vm.prank(admin1);
        recovery.cancelUnpauseProposal(wrongNonce, reviewedHash);
        assertTrue(recovery.hasActiveUnpauseProposal());
        assertEq(nonce(), reviewed);
    }
}
