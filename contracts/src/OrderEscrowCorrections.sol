// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderEscrowLifecycle} from "./OrderEscrowLifecycle.sol";

/// @dev Reviews of an open issue: the hold that stops payment, and what the review puts in the place of the
///      evidence. It moves no money.
abstract contract OrderEscrowCorrections is OrderEscrowLifecycle {
    /// @notice Stops payment while a correction or an issue is reviewed. It moves no money. The inspection
    ///         pauses until the review ends, because the buyer cannot accept in that time. It also works on a
    ///         paused order. Payment waits for every open correction.
    /// @param raisedAt When the issue was raised, which can be before the Oracle could record it. An issue
    ///        from after the inspection only delays a payment that silence already earned.
    function holdForCorrection(bytes32 key, bytes32 correction, uint64 raisedAt) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = trades[key];
        if (
            trade.phase == Phase.Unfunded || trade.phase == Phase.Closed || correction == bytes32(0)
                || corrections[key][correction] != CorrectionReview.None
        ) revert InvalidOrderState();
        if (raisedAt == 0 || raisedAt > block.timestamp) revert InvalidOrderEvidence();
        corrections[key][correction] = CorrectionReview.Open;
        ++evidenceRevision[key];
        if (trade.openCorrections == 0) heldSince[key] = uint64(block.timestamp);
        // An inspection that a hold paused has not ended, so whatever is raised in that time is timely.
        bool inTime = raisedAt < trade.inspectionEndsAt || heldSince[key] < trade.inspectionEndsAt;
        timely[key][correction] = inTime;
        if (inTime) ++openTimely[key];
        ++trade.openCorrections;
        ++trade.correctionCount;
        emit CorrectionHeld(key, correction);
    }

    /// @notice Ends the review of exactly the correction that was held.
    /// @param replacement Unchanged when the review found that the evidence still stands. The buyer then keeps
    ///        exactly the time that was left, and any signed acceptance stays. Otherwise it is new evidence of an
    ///        arrival or of a total loss, and an earlier acceptance no longer applies. Evidence that this order
    ///        used before cannot return, because a signature for it would return too.
    function resolveCorrection(bytes32 key, bytes32 correction, bytes32 review, Replacement calldata replacement)
        external
        nonReentrant
    {
        _requireOrderOracle();
        _requireDisbursementAllowed(key);
        Trade storage trade = trades[key];
        if (trade.disputeEvidence != bytes32(0)) revert OrderDisputed();
        bool known = corrections[key][correction] == CorrectionReview.Open;
        if (!known || review == bytes32(0)) revert InvalidOrderEvidence();
        // Another issue can still be open. Only its own review can say what that one changes.
        bool earned = trade.silenceCounts && !timely[key][correction] && _inspectionEnded(key, trade);
        if (timely[key][correction]) --openTimely[key];
        corrections[key][correction] = CorrectionReview.Finished;
        ++evidenceRevision[key];
        --trade.openCorrections;
        _returnHeldTime(key, trade);
        if (replacement.kind != ReplacementKind.Unchanged) {
            _replaceEvidence(key, trade, replacement, earned);
        } else if (
            replacement.evidence != bytes32(0) || replacement.signedRequirements != bytes32(0)
                || replacement.notice != bytes32(0) || replacement.verifiedNetGrams != 0
                || replacement.happenedAt != 0
        ) {
            revert InvalidOrderEvidence();
        }
        emit CorrectionResolved(
            key,
            correction,
            review,
            replacement.kind,
            replacement.evidence,
            replacement.notice,
            replacement.happenedAt,
            trade.inspectionEndsAt,
            trade.silenceCounts
        );
    }

    /// @dev Gives the buyer the signed time for what it now has to review. New loss documents get the whole loss
    ///      review. Goods that were reported lost and then arrived were never inspected, so they get the whole
    ///      inspection. Goods that the buyer could already inspect get the signed reinspection period.
    ///      Silence counts again only when that period was signed and the goods were not late. A correction never
    ///      turns silence back on or shortens a deadline. If silence earned the payment before the issue was
    ///      raised, the new evidence is recorded and the payment stays earned.
    function _replaceEvidence(bytes32 key, Trade storage trade, Replacement calldata replacement, bool earned)
        private
    {
        (bytes32 signed, bytes32 evidence) = (replacement.signedRequirements, replacement.evidence);
        (bytes32 notice, uint64 happenedAt) = (replacement.notice, replacement.happenedAt);
        bool lost = replacement.kind == ReplacementKind.Loss;
        if (
            trade.phase != Phase.InspectionOpen || usedDeliveryEvidence[key][evidence]
                || (lost && replacement.verifiedNetGrams != 0)
        ) revert InvalidOrderEvidence();
        if (lost) _requireLoss(trade, signed, evidence, notice, happenedAt);
        else _requireDelivery(trade, signed, evidence, notice, replacement.verifiedNetGrams, happenedAt);

        uint32 again = trade.policy.reinspectionSeconds;
        uint32 period = again;
        if (lost) period = trade.policy.lossReviewSeconds;
        else if (reportedLost[key] && trade.policy.inspectionSeconds > again) period = trade.policy.inspectionSeconds;
        // An earned payment gives no time to inspect, so found goods keep their claim to the whole inspection.
        if (lost || !earned) reportedLost[key] = lost;
        trade.deliveryEvidence = evidence;
        usedDeliveryEvidence[key][evidence] = true;
        bool onTime = _onTime(key, PerformanceMilestone.Delivery, trade.policy.deliveryBy, happenedAt);
        if (earned) return;
        if (again == 0 || !onTime) trade.silenceCounts = false;
        uint256 endsAt = block.timestamp + period;
        if (period != 0 && endsAt > trade.inspectionEndsAt) trade.inspectionEndsAt = uint64(endsAt);
    }

    /// @dev An inspection that ended before the hold gets no time back, so an earned payment stays earned.
    function _returnHeldTime(bytes32 key, Trade storage trade) private {
        uint64 since = heldSince[key];
        bool paused = trade.phase == Phase.InspectionOpen && since < trade.inspectionEndsAt;
        if (paused) trade.inspectionEndsAt += uint64(block.timestamp) - since;
        heldSince[key] = uint64(block.timestamp);
    }
}
