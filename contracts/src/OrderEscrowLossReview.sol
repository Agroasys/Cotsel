// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowLifecycle} from "./OrderEscrowLifecycle.sol";

/// @dev The one step that delivery terms add to the lifecycle. Everything after it, including acceptance,
///      dispute, silence and correction, is the ordinary inspection.
abstract contract OrderEscrowLossReview is OrderEscrowLifecycle {
    /// @notice Opens the signed review of loss documents when all goods were lost after risk passed to the
    ///         buyer. Nothing was delivered, so this never records a delivery. The buyer can accept or dispute
    ///         as in an inspection.
    function openLossReview(
        bytes32 key,
        bytes32 signedRequirements,
        bytes32 lossEvidence,
        bytes32 deliveredNotice,
        uint64 lostAt,
        bool silenceAgreed
    ) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = _requireOrdinary(key, Phase.OriginReleased);
        if (
            trade.policy.lossReviewSeconds == 0 || signedRequirements != trade.policy.lossEvidenceHash
                || lossEvidence == bytes32(0) || deliveredNotice == bytes32(0) || lostAt < trade.handedOverAt
        ) revert InvalidOrderEvidence();
        // Goods that were already late when they were lost leave the buyer's claim for delay open.
        lossReviewed[key] = true;
        _openReview(key, trade, trade.policy.lossReviewSeconds, lossEvidence, lostAt, silenceAgreed);
        emit LossReviewOpened(
            key, block.timestamp, trade.inspectionEndsAt, lossEvidence, deliveredNotice, lostAt, trade.silenceCounts
        );
    }
}
