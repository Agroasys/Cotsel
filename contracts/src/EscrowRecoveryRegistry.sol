// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IRecoveryAuthority {
    function isAdmin(address actor) external view returns (bool);
    function governanceEpoch() external view returns (uint256);
    function governanceApprovals() external view returns (uint256);
    function checkRecoveryScope(uint8 scope, uint256 tradeId) external view;
    function applyRecovery(uint8 scope, uint256 tradeId, bool protective, address actor) external;
    function recordRecoveryProposal(address actor, uint8 scope, uint256 tradeId, bytes32 incidentRef, uint256 nonce, bool replaced) external;
    function recordRecoveryApproval(address actor, uint256 count, bool cancelled) external;
    function treasuryPayoutAddress() external view returns (address);
    function treasurySweepExecuted(bytes32 batchReference) external view returns (bool);
    function claimTreasuryExact(bytes32 batchReference, uint256 amount, address receiver, uint256 deadline) external;
}

/// @notice Immutable recovery authority bound to its creating escrow and that escrow's current administrators.
/// @dev No financial custody, delegatecall, administrator key, or upgrade mechanism.
contract EscrowRecoveryRegistry {
    error EscrowOnlyRecoveryEscrow();
    error EscrowOnlyAdmin();
    error EscrowInvalidRecoveryPolicy();
    error EscrowInvalidIncidentReference();
    error EscrowInvalidClearance();
    error EscrowClearanceRequired();
    error EscrowClearanceExpired();
    error EscrowActiveProposalExists();
    error EscrowNoActiveProposal();
    error EscrowStaleGovernanceProposal();
    error EscrowAlreadyExecuted();
    error EscrowAlreadyApproved();
    error EscrowProposalExpired();
    error EscrowInvalidEmergencyTreasurySweep();
    error EscrowNotEnoughApprovals();

    struct Policy {
        uint48 maxEvidenceAge;
        uint48 maxCertificateLifetime;
        bytes32 verificationPolicyDigest;
    }
    struct Protection {
        uint256 generation;
        uint256 episode;
        bytes32 incidentCommitment;
        bool restricted;
    }
    struct UnpauseProposal {
        uint8 scope;
        uint256 tradeId;
        bytes32 incidentRef;
        uint256 approvalCount;
        bool executed;
        uint256 createdAt;
        address proposer;
        uint256 epoch;
        uint256 proposalNonce;
    }
    struct ClearanceCertificate {
        uint256 chainId;
        address escrowAddress;
        uint8 scope;
        uint256 tradeId;
        uint256 episode;
        uint256 protectionGeneration;
        bytes32 incidentCommitment;
        bytes32 evidenceDigest;
        bytes32 verificationPolicyDigest;
        uint48 observedAt;
        uint48 expiresAt;
        uint256 proposalNonce;
        uint256 governanceEpoch;
    }
    struct EmergencyTreasurySweep {
        bytes32 batchReference;
        uint256 amount;
        address receiver;
        uint256 deadline;
        uint256 epoch;
    }
    struct EmergencyTreasuryApproval {
        bytes32 intentHash;
        uint256 deadline;
        uint256 epoch;
        uint256 approvalCount;
    }

    event UnpauseProposed(address indexed proposer, uint8 scope, uint256 tradeId, bytes32 incidentRef, uint256 epoch);
    event UnpauseProposalBound(uint256 indexed proposalNonce, bytes32 indexed incidentRef);
    event UnpauseApproved(address indexed approver, uint256 approvalCount, uint256 requiredApprovals);
    event UnpauseProposalCancelled(address indexed cancelledBy);
    event ReconciliationClearanceBound(uint256 indexed proposalNonce, bytes32 indexed certificateHash);
    event ProtectionAdvanced(uint8 indexed scope, uint256 indexed tradeId, uint256 generation);
    event ReconciliationContained(uint256 indexed tradeId, bytes32 indexed incidentRef, uint256 episode, uint256 generation, bytes32 incidentCommitment);
    event EmergencyTreasurySweepApproved(bytes32 indexed batchReference, bytes32 indexed intentHash, address indexed administrator, uint256 approvalCount);
    event EmergencyTreasurySweepExecuted(bytes32 indexed batchReference, address indexed administrator);

    uint256 private constant PROPOSAL_TTL = 7 days;
    uint256 private constant TREASURY_APPROVAL_TTL = 5 minutes;
    bytes32 public constant CERTIFICATE_DOMAIN = keccak256("agroasys.reconciliation-clearance.v1");
    bytes32 public constant INCIDENT_DOMAIN = keccak256("agroasys.reconciliation-episode.v1");
    address public immutable escrow;
    uint48 public immutable maxEvidenceAge;
    uint48 public immutable maxCertificateLifetime;
    bytes32 public immutable verificationPolicyDigest;
    mapping(bytes32 => Protection) private protections;
    mapping(uint256 => mapping(address => bool)) private approvals;
    UnpauseProposal private currentProposal;
    ClearanceCertificate private currentCertificate;
    uint256 public proposalNonce;
    uint256 public proposalProtectionGeneration;
    bytes32 public certificateHash;
    bytes32 public proposalHash;
    bool public hasActiveUnpauseProposal;
    mapping(bytes32 => EmergencyTreasuryApproval) public emergencyTreasuryApprovals;
    mapping(bytes32 => mapping(address => bool)) public emergencyTreasuryHasApproved;

    constructor(Policy memory policy) {
        if (policy.maxEvidenceAge == 0 || policy.maxCertificateLifetime == 0
            || policy.maxCertificateLifetime > PROPOSAL_TTL || policy.verificationPolicyDigest == bytes32(0)) {
            revert EscrowInvalidRecoveryPolicy();
        }
        escrow = msg.sender;
        maxEvidenceAge = policy.maxEvidenceAge;
        maxCertificateLifetime = policy.maxCertificateLifetime;
        verificationPolicyDigest = policy.verificationPolicyDigest;
    }

    modifier onlyEscrow() {
        if (msg.sender != escrow) revert EscrowOnlyRecoveryEscrow();
        _;
    }

    function _key(uint8 scope, uint256 tradeId) private pure returns (bytes32) {
        return keccak256(abi.encode(scope, scope == 2 ? tradeId : 0));
    }

    function protection(uint8 scope, uint256 tradeId) external view returns (Protection memory) {
        return protections[_key(scope, tradeId)];
    }

    function unpauseProposal() external view returns (UnpauseProposal memory) {
        return currentProposal;
    }

    function clearanceCertificate() external view returns (ClearanceCertificate memory) {
        return currentCertificate;
    }

    /// @notice Read identity and displayed proposal facts in one atomic call.
    function recoverySnapshot() external view returns (UnpauseProposal memory, bool, bytes32, bytes32) {
        return (currentProposal, hasActiveUnpauseProposal, proposalHash, certificateHash);
    }

    function unpauseHasApproved(address actor) external view returns (bool) {
        return hasActiveUnpauseProposal && approvals[proposalNonce][actor]
            && IRecoveryAuthority(escrow).isAdmin(actor);
    }

    function protect(uint8 scope, uint256 tradeId) external onlyEscrow {
        emit ProtectionAdvanced(scope, tradeId, ++protections[_key(scope, tradeId)].generation);
    }

    function containReconciliation(uint256 tradeId, bytes32 incidentRef) external {
        _requireAdmin(msg.sender);
        if (incidentRef == bytes32(0)) revert EscrowInvalidIncidentReference();
        Protection storage state = protections[_key(2, tradeId)];
        if (!state.restricted) {
            state.episode++;
            state.incidentCommitment = bytes32(0);
        }
        state.generation++;
        state.restricted = true;
        state.incidentCommitment = keccak256(abi.encode(INCIDENT_DOMAIN, block.chainid, escrow,
            state.incidentCommitment, tradeId, incidentRef, state.episode, state.generation));
        IRecoveryAuthority(escrow).applyRecovery(2, tradeId, true, msg.sender);
        emit ReconciliationContained(tradeId, incidentRef, state.episode, state.generation, state.incidentCommitment);
    }

    function refreshProtection(uint8 scope, uint256 tradeId) external {
        _requireAdmin(msg.sender);
        IRecoveryAuthority(escrow).checkRecoveryScope(scope, tradeId);
        emit ProtectionAdvanced(scope, tradeId, ++protections[_key(scope, tradeId)].generation);
    }

    function _requireAdmin(address actor) private view {
        if (!IRecoveryAuthority(escrow).isAdmin(actor)) revert EscrowOnlyAdmin();
    }

    function approveEmergencyTreasurySweep(EmergencyTreasurySweep calldata sweep) external {
        (bytes32 proposalKey, bytes32 intentHash) = _emergencyTreasuryIntent(sweep);
        EmergencyTreasuryApproval storage approval = emergencyTreasuryApprovals[proposalKey];
        if (approval.deadline <= block.timestamp || approval.epoch != sweep.epoch) {
            approval.intentHash = intentHash;
            approval.deadline = sweep.deadline;
            approval.epoch = sweep.epoch;
            approval.approvalCount = 0;
        }
        if (approval.intentHash != intentHash) revert EscrowInvalidEmergencyTreasurySweep();
        _recordTreasuryApproval(approval, sweep.batchReference);
    }

    function executeEmergencyTreasurySweep(EmergencyTreasurySweep calldata sweep) external {
        (bytes32 proposalKey, bytes32 intentHash) = _emergencyTreasuryIntent(sweep);
        EmergencyTreasuryApproval storage approval = emergencyTreasuryApprovals[proposalKey];
        if (approval.intentHash != intentHash) revert EscrowInvalidEmergencyTreasurySweep();
        if (!emergencyTreasuryHasApproved[intentHash][msg.sender]) {
            _recordTreasuryApproval(approval, sweep.batchReference);
        }
        if (approval.approvalCount < IRecoveryAuthority(escrow).governanceApprovals()) {
            revert EscrowNotEnoughApprovals();
        }
        delete emergencyTreasuryApprovals[proposalKey];
        IRecoveryAuthority(escrow).claimTreasuryExact(sweep.batchReference, sweep.amount, sweep.receiver, sweep.deadline);
        emit EmergencyTreasurySweepExecuted(sweep.batchReference, msg.sender);
    }

    function _emergencyTreasuryIntent(EmergencyTreasurySweep calldata sweep) private view returns (bytes32, bytes32) {
        _requireAdmin(msg.sender);
        IRecoveryAuthority authority = IRecoveryAuthority(escrow);
        if (sweep.batchReference == bytes32(0) || sweep.amount == 0
            || sweep.receiver != authority.treasuryPayoutAddress()
            || sweep.deadline <= block.timestamp || sweep.deadline > block.timestamp + TREASURY_APPROVAL_TTL
            || sweep.epoch != authority.governanceEpoch() || authority.treasurySweepExecuted(sweep.batchReference)) {
            revert EscrowInvalidEmergencyTreasurySweep();
        }
        return (
            keccak256(abi.encode(sweep.batchReference, sweep.amount, sweep.receiver, sweep.epoch)),
            keccak256(abi.encode(sweep))
        );
    }

    function _recordTreasuryApproval(EmergencyTreasuryApproval storage approval, bytes32 batchReference) private {
        if (emergencyTreasuryHasApproved[approval.intentHash][msg.sender]) revert EscrowAlreadyApproved();
        emergencyTreasuryHasApproved[approval.intentHash][msg.sender] = true;
        emit EmergencyTreasurySweepApproved(batchReference, approval.intentHash, msg.sender, ++approval.approvalCount);
    }

    function _stale() private view returns (bool) {
        UnpauseProposal storage proposal = currentProposal;
        return proposal.epoch != IRecoveryAuthority(escrow).governanceEpoch()
            || block.timestamp > proposal.createdAt + PROPOSAL_TTL
            || proposalProtectionGeneration != protections[_key(proposal.scope, proposal.tradeId)].generation
            || (certificateHash != bytes32(0) && block.timestamp >= currentCertificate.expiresAt);
    }

    function _propose(address actor, uint8 scope, uint256 tradeId, bytes32 incidentRef) private returns (uint256) {
        _requireAdmin(actor);
        IRecoveryAuthority(escrow).checkRecoveryScope(scope, tradeId);
        if (incidentRef == bytes32(0)) revert EscrowInvalidIncidentReference();
        if (scope > 2 || (scope != 2 && tradeId != 0)) revert EscrowInvalidClearance();
        if (hasActiveUnpauseProposal && !_stale()) revert EscrowActiveProposalExists();
        bool replaced = hasActiveUnpauseProposal;
        proposalNonce++;
        currentProposal = UnpauseProposal(scope, tradeId, incidentRef, 1, false, block.timestamp,
            actor, IRecoveryAuthority(escrow).governanceEpoch(), proposalNonce);
        proposalProtectionGeneration = protections[_key(scope, tradeId)].generation;
        approvals[proposalNonce][actor] = true;
        hasActiveUnpauseProposal = true;
        certificateHash = bytes32(0);
        delete currentCertificate;
        IRecoveryAuthority(escrow).recordRecoveryProposal(actor, scope, tradeId, incidentRef, proposalNonce, replaced);
        return proposalNonce;
    }

    function _commitProposal() private {
        UnpauseProposal storage p = currentProposal;
        proposalHash = keccak256(abi.encode(keccak256("agroasys.recovery-proposal.v1"), block.chainid,
            escrow, address(this), p.scope, p.tradeId, p.incidentRef, p.epoch, proposalProtectionGeneration,
            p.proposalNonce, p.createdAt, p.proposer, certificateHash));
    }

    function proposeUnpause(uint8 scope, uint256 tradeId, bytes32 incidentRef) external returns (uint256) {
        if (protections[_key(scope, tradeId)].restricted) revert EscrowClearanceRequired();
        uint256 nonce = _propose(msg.sender, scope, tradeId, incidentRef);
        _commitProposal();
        return nonce;
    }

    function proposeReconciliationUnpause(uint256 tradeId, bytes32 incidentRef, bytes calldata encodedCertificate)
        external returns (uint256)
    {
        ClearanceCertificate memory certificate = abi.decode(encodedCertificate, (ClearanceCertificate));
        if (certificate.tradeId != tradeId || keccak256(encodedCertificate) != keccak256(abi.encode(certificate))) revert EscrowInvalidClearance();
        Protection storage state = protections[_key(2, certificate.tradeId)];
        if (!state.restricted || certificate.scope != 2 || certificate.chainId != block.chainid
            || certificate.escrowAddress != escrow || certificate.episode != state.episode
            || certificate.protectionGeneration != state.generation
            || certificate.incidentCommitment != state.incidentCommitment
            || certificate.evidenceDigest == bytes32(0)
            || certificate.verificationPolicyDigest != verificationPolicyDigest
            || certificate.proposalNonce != proposalNonce + 1
            || certificate.governanceEpoch != IRecoveryAuthority(escrow).governanceEpoch()) {
            revert EscrowInvalidClearance();
        }
        if (certificate.observedAt > block.timestamp || certificate.expiresAt <= block.timestamp
            || certificate.expiresAt > block.timestamp + maxCertificateLifetime
            || uint256(certificate.expiresAt) > uint256(certificate.observedAt) + maxEvidenceAge) {
            revert EscrowInvalidClearance();
        }
        uint256 nonce = _propose(msg.sender, 2, certificate.tradeId, incidentRef);
        currentCertificate = certificate;
        certificateHash = keccak256(abi.encode(CERTIFICATE_DOMAIN, certificate));
        _commitProposal();
        emit ReconciliationClearanceBound(nonce, certificateHash);
        return nonce;
    }

    function _requireCurrent(uint256 expectedNonce, bytes32 expectedHash) private view {
        if (!hasActiveUnpauseProposal) revert EscrowNoActiveProposal();
        if (currentProposal.proposalNonce != expectedNonce || proposalHash != expectedHash) revert EscrowStaleGovernanceProposal();
        if (currentProposal.executed) revert EscrowAlreadyExecuted();
    }

    function approveUnpause(uint256 expectedNonce, bytes32 expectedHash)
        external returns (uint8 scope, uint256 tradeId, uint256 count, bool executed)
    {
        address actor = msg.sender;
        _requireAdmin(actor);
        _requireCurrent(expectedNonce, expectedHash);
        UnpauseProposal storage proposal = currentProposal;
        IRecoveryAuthority(escrow).checkRecoveryScope(proposal.scope, proposal.tradeId);
        Protection storage state = protections[_key(proposal.scope, proposal.tradeId)];
        if (proposal.epoch != IRecoveryAuthority(escrow).governanceEpoch()
            || proposalProtectionGeneration != state.generation) revert EscrowStaleGovernanceProposal();
        if (block.timestamp > proposal.createdAt + PROPOSAL_TTL) revert EscrowProposalExpired();
        if (certificateHash != bytes32(0)) {
            if (block.timestamp >= currentCertificate.expiresAt) revert EscrowClearanceExpired();
            if (!state.restricted || state.incidentCommitment != currentCertificate.incidentCommitment) {
                revert EscrowInvalidClearance();
            }
        } else if (state.restricted) revert EscrowClearanceRequired();
        if (approvals[expectedNonce][actor]) revert EscrowAlreadyApproved();
        approvals[expectedNonce][actor] = true;
        proposal.approvalCount++;
        if (proposal.approvalCount >= IRecoveryAuthority(escrow).governanceApprovals()) {
            proposal.executed = true;
            hasActiveUnpauseProposal = false;
            if (certificateHash != bytes32(0)) state.restricted = false;
            IRecoveryAuthority(escrow).applyRecovery(proposal.scope, proposal.tradeId, false, actor);
        }
        IRecoveryAuthority(escrow).recordRecoveryApproval(actor, proposal.approvalCount, false);
        return (proposal.scope, proposal.tradeId, proposal.approvalCount, proposal.executed);
    }

    function cancelUnpauseProposal(uint256 expectedNonce, bytes32 expectedHash) external {
        address actor = msg.sender;
        _requireAdmin(actor);
        _requireCurrent(expectedNonce, expectedHash);
        if (actor != currentProposal.proposer && !_stale()) revert EscrowActiveProposalExists();
        hasActiveUnpauseProposal = false;
        delete currentProposal;
        delete currentCertificate;
        certificateHash = bytes32(0);
        proposalHash = bytes32(0);
        IRecoveryAuthority(escrow).recordRecoveryApproval(actor, 0, true);
    }
}
