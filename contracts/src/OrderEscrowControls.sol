// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {OrderEscrowFunding} from "./OrderEscrowFunding.sol";
import {EscrowRecoveryRegistry, IRecoveryAuthority} from "./EscrowRecoveryRegistry.sol";

/// @dev Emergency containment, governed recovery and treasury sweeps. The concrete escrow supplies the
///      approved operational roles.
abstract contract OrderEscrowControls is OrderEscrowFunding, IRecoveryAuthority {
    using SafeERC20 for IERC20;

    error InvalidResolutionApproval();
    error UnauthorizedAdministrator();
    error RestrictedOrderAction();
    error InvalidRecoveryScope();
    error UnauthorizedRecoveryCall();
    error InvalidTreasurySweep();

    uint8 private constant GLOBAL_SCOPE = 0;
    uint8 private constant CLAIMS_SCOPE = 1;
    uint8 internal constant ORDER_SCOPE = 2;
    EscrowRecoveryRegistry public immutable recoveryRegistry;
    bool public globallyPaused;
    bool public claimsPaused;
    mapping(bytes32 => bool) public orderPaused;
    mapping(bytes32 => bool) public treasurySweepExecuted;
    uint256 public totalProtected;
    uint256 public treasuryAccrued;

    event OrderProtectionChanged(uint8 indexed scope, uint256 indexed tradeId, bool restricted, address actor);
    event RecoveryProposalRecorded(
        address indexed actor, uint8 scope, uint256 tradeId, bytes32 incidentRef, uint256 nonce, bool replaced
    );
    event RecoveryApprovalRecorded(address indexed actor, uint256 count, bool cancelled);
    event TreasurySwept(bytes32 indexed batch, address indexed receiver, uint256 amount);

    constructor(EscrowRecoveryRegistry.Policy memory recoveryPolicy) {
        recoveryRegistry = new EscrowRecoveryRegistry(recoveryPolicy);
    }

    function pause() external {
        _requireAdministrator(msg.sender);
        if (globallyPaused) revert InvalidRecoveryScope();
        globallyPaused = true;
        recoveryRegistry.protect(GLOBAL_SCOPE, 0);
        emit OrderProtectionChanged(GLOBAL_SCOPE, 0, true, msg.sender);
    }

    function pauseClaims() external {
        _requireAdministrator(msg.sender);
        if (claimsPaused) revert InvalidRecoveryScope();
        claimsPaused = true;
        recoveryRegistry.protect(CLAIMS_SCOPE, 0);
        emit OrderProtectionChanged(CLAIMS_SCOPE, 0, true, msg.sender);
    }

    function pauseTrade(uint256 tradeId) external {
        _requireAdministrator(msg.sender);
        if (fundedAgreement[bytes32(tradeId)] == bytes32(0) || orderPaused[bytes32(tradeId)]) {
            revert InvalidRecoveryScope();
        }
        orderPaused[bytes32(tradeId)] = true;
        recoveryRegistry.protect(ORDER_SCOPE, tradeId);
        emit OrderProtectionChanged(ORDER_SCOPE, tradeId, true, msg.sender);
    }

    function checkRecoveryScope(uint8 scope, uint256 tradeId) public view {
        if (
            (scope == GLOBAL_SCOPE && tradeId == 0 && globallyPaused && _orderOracleAvailable())
                || (scope == CLAIMS_SCOPE && tradeId == 0 && claimsPaused)
                || (scope == ORDER_SCOPE && orderPaused[bytes32(tradeId)])
        ) return;
        revert InvalidRecoveryScope();
    }

    function applyRecovery(uint8 scope, uint256 tradeId, bool protective, address actor) external {
        _requireRecoveryRegistry();
        _requireAdministrator(actor);
        if (protective) {
            if (scope != ORDER_SCOPE || fundedAgreement[bytes32(tradeId)] == bytes32(0)) {
                revert InvalidRecoveryScope();
            }
            orderPaused[bytes32(tradeId)] = true;
        } else {
            checkRecoveryScope(scope, tradeId);
            if (scope == GLOBAL_SCOPE) globallyPaused = false;
            else if (scope == CLAIMS_SCOPE) claimsPaused = false;
            else orderPaused[bytes32(tradeId)] = false;
        }
        emit OrderProtectionChanged(scope, tradeId, protective, actor);
    }

    function recordRecoveryProposal(
        address actor,
        uint8 scope,
        uint256 tradeId,
        bytes32 incidentRef,
        uint256 nonce,
        bool replaced
    ) external {
        _requireRecoveryRegistry();
        emit RecoveryProposalRecorded(actor, scope, tradeId, incidentRef, nonce, replaced);
    }

    function recordRecoveryApproval(address actor, uint256 count, bool cancelled) external {
        _requireRecoveryRegistry();
        emit RecoveryApprovalRecorded(actor, count, cancelled);
    }

    function claimTreasuryExact(bytes32 batchReference, uint256 amount, address receiver, uint256 deadline)
        external
        nonReentrant
    {
        if (msg.sender != address(recoveryRegistry) && !_isTreasuryExecutor(msg.sender)) {
            revert InvalidTreasurySweep();
        }
        if (
            claimsPaused || batchReference == bytes32(0) || treasurySweepExecuted[batchReference]
                || deadline <= block.timestamp || amount == 0 || amount > treasuryAccrued || receiver == address(0)
                || receiver != treasuryPayoutAddress()
        ) revert InvalidTreasurySweep();

        treasurySweepExecuted[batchReference] = true;
        treasuryAccrued -= amount;
        asset.safeTransfer(receiver, amount);
        emit TreasurySwept(batchReference, receiver, amount);
    }

    function _requireDisbursementAllowed(bytes32 key) internal view {
        if (globallyPaused || orderPaused[key]) revert RestrictedOrderAction();
    }

    function _globalProtectionGeneration() internal view returns (uint256) {
        return recoveryRegistry.protection(GLOBAL_SCOPE, 0).generation;
    }

    function _requireAdministrator(address actor) internal view {
        if (!isAdmin(actor)) revert UnauthorizedAdministrator();
    }

    function _requireRecoveryRegistry() private view {
        if (msg.sender != address(recoveryRegistry)) revert UnauthorizedRecoveryCall();
    }

    function isAdmin(address actor) public view virtual returns (bool);

    function governanceApprovals() public view returns (uint256 quorum) {
        quorum = _orderGovernanceApprovals();
        if (quorum < 2) revert InvalidResolutionApproval();
    }

    function _orderGovernanceApprovals() internal view virtual returns (uint256);
    function governanceEpoch() public view virtual returns (uint256);
    function treasuryPayoutAddress() public view virtual returns (address);
    function _isTreasuryExecutor(address actor) internal view virtual returns (bool);
    function _orderOracleAvailable() internal view virtual returns (bool);
    function _requireOrderOracle() internal view virtual;
    function _requireOrderRelayer() internal view virtual;
}
