// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LaunchSettlementSchedule} from "./LaunchSettlementSchedule.sol";
import {OrderEscrowControls} from "./OrderEscrowControls.sol";
import {OrderEscrowTypes} from "./OrderEscrowTypes.sol";
import {EscrowRecoveryRegistry} from "./EscrowRecoveryRegistry.sol";
import {OrderSettlementPolicy} from "./OrderSettlementPolicy.sol";

/// @dev One lifecycle per funded order: two ordinary releases, one signed refund when the supplier never
///      performs, protective holds, and governed allocation of what remains.
abstract contract OrderEscrowLifecycle is OrderEscrowTypes, OrderEscrowControls {
    using SafeERC20 for IERC20;
    using OrderSettlementPolicy for OrderSettlementPolicy.Terms;

    uint256 private constant RESOLUTION_APPROVAL_LIFETIME = 7 days;
    mapping(bytes32 => Trade) private trades;
    mapping(bytes32 => mapping(PerformanceMilestone => DeadlineNotice)) public deadlineNotices;
    /// @dev Orders whose review began with a report that all goods were lost.
    mapping(bytes32 => bool) internal lossReviewed;
    mapping(bytes32 => mapping(bytes32 => CorrectionReview)) public corrections;
    mapping(bytes32 => mapping(bytes32 => bool)) private usedDeliveryEvidence;
    /// @dev Since when the running inspection is paused by a hold.
    mapping(bytes32 => uint64) private heldSince;
    /// @dev Corrections from before the inspection ended, and how many are open. Only they can change who earned.
    mapping(bytes32 => mapping(bytes32 => bool)) private timely;
    mapping(bytes32 => uint256) private openTimely;
    /// @dev Advances with every recorded fact, so an approval never outlives the evidence it was given on.
    mapping(bytes32 => uint256) private evidenceRevision;
    uint256 public resolutionCounter;
    mapping(bytes32 => uint256) public activeResolution;
    mapping(uint256 => Resolution) public resolutions;
    mapping(uint256 => mapping(address => bool)) public resolutionApproved;

    constructor(EscrowRecoveryRegistry.Policy memory recoveryPolicy) OrderEscrowControls(recoveryPolicy) {}

    function getTrade(bytes32 key) external view returns (Trade memory) {
        return trades[key];
    }

    function _enrollOrder(
        Agreement calldata agreement,
        OrderSettlementPolicy.Terms calldata policy,
        bytes calldata buyerSignature,
        bytes calldata supplierSignature,
        TokenAuthorization calldata tokenAuthorization
    ) internal returns (bytes32 key) {
        if (globallyPaused) revert RestrictedOrderAction();
        bytes32 digest;
        (key, digest) = _fundOrderAgreement(agreement, policy, buyerSignature, supplierSignature, tokenAuthorization);
        Trade storage trade = trades[key];
        trade.buyer = agreement.buyer;
        trade.supplier = agreement.supplier;
        trade.revision = agreement.revision;
        trade.phase = Phase.Locked;
        trade.firstTranche = agreement.firstTranche;
        trade.finalTranche = agreement.finalTranche;
        trade.fees = agreement.logisticsFee + agreement.platformFees;
        trade.remaining = agreement.total;
        trade.policy = policy;
        totalProtected += agreement.total;
        emit OrderFunded(key, digest, agreement.policyHash, agreement.total);
    }

    /// @param handedOverAt When the goods were handed over. Late verification does not make a timely
    ///        handover late.
    function releaseOrigin(
        bytes32 key,
        bytes32 signedRequirements,
        bytes32 verifiedEvidence,
        uint64 verifiedNetGrams,
        uint64 handedOverAt
    ) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = _requireOrdinary(key, Phase.Locked);
        if (
            signedRequirements != trade.policy.originEvidenceHash || verifiedEvidence == bytes32(0)
                || !trade.policy.covers(verifiedNetGrams)
                || !_onTime(key, PerformanceMilestone.OriginCustody, trade.policy.originHandoverBy, handedOverAt)
        ) revert InvalidOrderEvidence();

        ++evidenceRevision[key];
        trade.phase = Phase.OriginReleased;
        trade.handedOverAt = handedOverAt;
        trade.remaining -= trade.firstTranche + trade.fees;
        totalProtected -= trade.firstTranche + trade.fees;
        treasuryAccrued += trade.fees;
        asset.safeTransfer(trade.supplier, trade.firstTranche);
        emit OriginReleased(key, trade.supplier, trade.firstTranche, trade.fees, verifiedEvidence, handedOverAt);
    }

    /// @dev Records when the cargo left. A late departure is a fact for notice, cure and dispute. It does
    ///      not stop a later delivery from being recorded.
    function confirmDispatch(bytes32 key, bytes32 dispatchEvidence, uint64 dispatchedAt) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = _requireOrdinary(key, Phase.OriginReleased);
        if (
            trade.dispatchedAt != 0 || dispatchEvidence == bytes32(0) || dispatchedAt < trade.handedOverAt
                || dispatchedAt > block.timestamp
        ) revert InvalidOrderEvidence();
        ++evidenceRevision[key];
        trade.dispatchedAt = dispatchedAt;
        emit DispatchConfirmed(key, dispatchEvidence, dispatchedAt);
    }

    function recordDeadlineNotice(bytes32 key, PerformanceMilestone milestone, bytes32 deliveredNotice)
        external
        nonReentrant
        returns (uint256 cureDeadline)
    {
        _requireOrderOracle();
        _requireDisbursementAllowed(key);
        if (deliveredNotice == bytes32(0)) revert InvalidOrderEvidence();

        Trade storage trade = trades[key];
        DeadlineNotice storage notice = deadlineNotices[key][milestone];
        if (notice.provedAt != 0) {
            if (notice.evidence != deliveredNotice) revert InvalidOrderEvidence();
            return notice.provedAt + trade.policy.cureSeconds;
        }
        uint256 deadline;
        if (milestone == PerformanceMilestone.OriginCustody && trade.phase == Phase.Locked) {
            deadline = trade.policy.originHandoverBy;
        } else if (trade.phase == Phase.OriginReleased) {
            if (milestone == PerformanceMilestone.Dispatch && trade.dispatchedAt == 0) {
                deadline = trade.policy.dispatchBy;
            } else if (milestone == PerformanceMilestone.Delivery) {
                deadline = trade.policy.deliveryBy;
            }
        }
        if (deadline == 0 || block.timestamp <= deadline) revert InvalidOrderState();

        ++evidenceRevision[key];
        notice.provedAt = block.timestamp;
        notice.evidence = deliveredNotice;
        cureDeadline = block.timestamp + trade.policy.cureSeconds;
        emit DeadlineNoticeProved(key, milestone, cureDeadline, deliveredNotice);
    }

    /// @notice Returns the money when the supplier never handed the goods over, if both companies signed
    ///         for that remedy. It needs proven notice and the whole cure period.
    function refundUnperformed(bytes32 key, bytes32 nonPerformanceEvidence) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = _requireOrdinary(key, Phase.Locked);
        uint256 noticedAt = deadlineNotices[key][PerformanceMilestone.OriginCustody].provedAt;
        if (
            !trade.policy.allowsOriginRefund || nonPerformanceEvidence == bytes32(0) || noticedAt == 0
                || block.timestamp <= noticedAt + trade.policy.cureSeconds
        ) revert RefundNotAvailable();
        uint256 feesKept = trade.policy.feesKeptBeforeOrigin;
        uint256 amount = trade.remaining - feesKept;
        _closeTrade(trade, feesKept);
        asset.safeTransfer(trade.buyer, amount);
        emit UnperformedOrderRefunded(key, trade.buyer, amount, feesKept, nonPerformanceEvidence);
    }

    /// @dev The clock starts now, never earlier, so late verification cannot shorten the buyer's inspection.
    ///      The buyer does not have to confirm receipt.
    /// @param silenceAgreed False when the verified record says that silence no longer counts, for example
    ///        after a material correction without a signed reinspection period. It can only end silence.
    function openInspection(
        bytes32 key,
        bytes32 signedRequirements,
        bytes32 deliveryEvidence,
        bytes32 deliveredNotice,
        uint64 verifiedNetGrams,
        uint64 deliveredAt,
        bool silenceAgreed
    ) external nonReentrant {
        _requireOrderOracle();
        Trade storage trade = _requireOrdinary(key, Phase.OriginReleased);
        if (
            trade.dispatchedAt == 0 || signedRequirements != trade.policy.destinationEvidenceHash
                || deliveryEvidence == bytes32(0) || deliveredNotice == bytes32(0)
                || !trade.policy.covers(verifiedNetGrams) || deliveredAt < trade.dispatchedAt
        ) revert InvalidOrderEvidence();

        _openReview(key, trade, trade.policy.inspectionSeconds, deliveryEvidence, deliveredAt, silenceAgreed);
        emit InspectionOpened(
            key,
            block.timestamp,
            trade.inspectionEndsAt,
            deliveryEvidence,
            deliveredNotice,
            deliveredAt,
            trade.silenceCounts
        );
    }

    function _openReview(
        bytes32 key,
        Trade storage trade,
        uint32 reviewSeconds,
        bytes32 evidence,
        uint64 happenedAt,
        bool silenceAgreed
    ) internal {
        ++evidenceRevision[key];
        trade.phase = Phase.InspectionOpen;
        trade.inspectionOpenedAt = uint64(block.timestamp);
        trade.inspectionEndsAt = uint64(block.timestamp + reviewSeconds);
        trade.deliveryEvidence = evidence;
        usedDeliveryEvidence[key][evidence] = true;
        // After a late delivery only the buyer's own acceptance or a governed resolution can pay.
        trade.silenceCounts = _onTime(key, PerformanceMilestone.Delivery, trade.policy.deliveryBy, happenedAt)
            && trade.policy.allowsDeemedAcceptance && silenceAgreed;
    }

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
    /// @param correctedDelivery Zero when the review found the delivery evidence still stands. The buyer then
    ///        keeps exactly the time that was left, and any signed acceptance stays. Otherwise an earlier
    ///        acceptance no longer applies, and silence counts again only after the signed reinspection
    ///        period. Evidence that this order used before cannot return, because a signature for it would
    ///        return too.
    /// @param deliveredAt When the goods arrived according to the corrected evidence. A late delivery ends
    ///        silence. A correction never turns silence back on. If silence earned the payment before the
    ///        issue was raised, the corrected evidence is recorded and the payment stays earned.
    function resolveCorrection(
        bytes32 key,
        bytes32 correction,
        bytes32 review,
        bytes32 correctedDelivery,
        uint64 verifiedNetGrams,
        uint64 deliveredAt
    ) external nonReentrant {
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
        if (correctedDelivery != bytes32(0)) {
            if (
                trade.phase != Phase.InspectionOpen || usedDeliveryEvidence[key][correctedDelivery]
                    || !trade.policy.covers(verifiedNetGrams) || deliveredAt < trade.dispatchedAt
            ) revert InvalidOrderEvidence();
            trade.deliveryEvidence = correctedDelivery;
            usedDeliveryEvidence[key][correctedDelivery] = true;
            bool onTime = _onTime(key, PerformanceMilestone.Delivery, trade.policy.deliveryBy, deliveredAt);
            // Once silence earned the payment, a later finding is a contractual claim.
            if (!earned && (trade.policy.reinspectionSeconds == 0 || !onTime)) {
                trade.silenceCounts = false;
            } else if (!earned) {
                uint256 endsAt = block.timestamp + _reviewAgainSeconds(key, trade);
                if (endsAt > trade.inspectionEndsAt) trade.inspectionEndsAt = uint64(endsAt);
            }
        }
        emit CorrectionResolved(
            key, correction, review, correctedDelivery, deliveredAt, trade.inspectionEndsAt, trade.silenceCounts
        );
    }

    /// @dev Goods that were reported lost and then arrived were never inspected, so the buyer gets the full
    ///      signed inspection period and not only the time to look again.
    function _reviewAgainSeconds(bytes32 key, Trade storage trade) private view returns (uint32) {
        uint32 again = trade.policy.reinspectionSeconds;
        uint32 full = trade.policy.inspectionSeconds;
        return lossReviewed[key] && full > again ? full : again;
    }

    /// @dev An inspection that ended before the hold gets no time back, so an earned payment stays earned.
    function _returnHeldTime(bytes32 key, Trade storage trade) private {
        uint64 since = heldSince[key];
        bool paused = trade.phase == Phase.InspectionOpen && since < trade.inspectionEndsAt;
        if (paused) trade.inspectionEndsAt += uint64(block.timestamp) - since;
        heldSince[key] = uint64(block.timestamp);
    }

    function acceptanceDigest(bytes32 key, uint64 expiresAt) public view returns (bytes32) {
        Trade storage trade = trades[key];
        return _acceptanceDigest(key, fundedAgreement[key], trade.deliveryEvidence, trade.inspectionOpenedAt, expiresAt);
    }

    function releaseAfterAcceptance(bytes32 key, uint64 expiresAt, bytes calldata buyerSignature)
        external
        nonReentrant
    {
        _requireOrderRelayer();
        Trade storage trade = _requireOrdinary(key, Phase.InspectionOpen);
        if (block.timestamp >= expiresAt || !_consented(trade.buyer, acceptanceDigest(key, expiresAt), buyerSignature)) revert InvalidAcceptance();
        _releaseFinal(key, trade, false);
    }

    /// @notice Pays the supplier when the signed inspection period ends without a response. The long stop
    ///         does not take this payment away.
    function releaseAfterInspectionExpiry(bytes32 key) external nonReentrant {
        _requireOrderRelayer();
        Trade storage trade = _requireOrdinary(key, Phase.InspectionOpen);
        if (!_orderOracleAvailable() || !_earnedBySilence(key, trade)) revert InvalidAcceptance();
        _releaseFinal(key, trade, true);
    }

    /// @notice Either company can stop ordinary payments and take the order to governed resolution.
    function protectDispute(bytes32 key, bytes32 evidence) external nonReentrant {
        Trade storage trade = trades[key];
        if (msg.sender != trade.buyer && msg.sender != trade.supplier) revert InvalidOrderState();
        _protectDispute(key, msg.sender, evidence);
    }

    function disputeDigest(bytes32 key, bytes32 evidence, uint64 expiresAt) public view returns (bytes32) {
        return _disputeDigest(key, fundedAgreement[key], evidence, expiresAt);
    }

    /// @notice Protects an order for a company that holds no gas. An order accepts one dispute, so the
    ///         signature cannot be used twice.
    function protectDisputeWithAuthorization(bytes32 key, bytes32 evidence, uint64 expiresAt, bytes calldata signature)
        external
        nonReentrant
    {
        _requireOrderRelayer();
        Trade storage trade = trades[key];
        bytes32 digest = disputeDigest(key, evidence, expiresAt);
        address raisedBy = _consented(trade.buyer, digest, signature) ? trade.buyer : trade.supplier;
        bool valid = block.timestamp < expiresAt && _consented(raisedBy, digest, signature);
        if (!valid) revert InvalidDisputeAuthorization();
        _protectDispute(key, raisedBy, evidence);
    }

    function _protectDispute(bytes32 key, address raisedBy, bytes32 evidence) private {
        Trade storage trade = trades[key];
        if (
            trade.phase == Phase.Unfunded || trade.phase == Phase.Closed || trade.disputeEvidence != bytes32(0)
                || evidence == bytes32(0)
        ) revert InvalidOrderState();
        // Late protection needs a review of an issue that was raised in time.
        if (_earnedBySilence(key, trade)) revert InspectionPeriodEnded();
        ++evidenceRevision[key];
        trade.disputeEvidence = evidence;
        emit DisputeProtected(key, raisedBy, evidence);
    }

    function proposeResolution(bytes32 key, uint256 supplierAmount, uint256 buyerAmount, bytes32 evidence)
        external
        nonReentrant
        returns (uint256 id)
    {
        _requireDisbursementAllowed(key);
        (bytes32 governanceContext, uint256 quorum) = _resolutionAuthority(key, msg.sender);
        if (quorum < 2 || governanceContext == bytes32(0)) revert InvalidResolutionApproval();
        _requireAllocation(key, trades[key], supplierAmount, buyerAmount, evidence);
        Resolution storage prior = resolutions[activeResolution[key]];
        bool active = prior.expiresAt > block.timestamp && prior.governanceContext == governanceContext;
        if (active) revert ActiveResolutionExists();

        id = ++resolutionCounter;
        activeResolution[key] = id;
        resolutions[id] = Resolution({
            orderKey: key,
            evidence: evidence,
            governanceContext: governanceContext,
            supplierAmount: supplierAmount,
            buyerAmount: buyerAmount,
            expiresAt: block.timestamp + RESOLUTION_APPROVAL_LIFETIME,
            approvals: 1
        });
        resolutionApproved[id][msg.sender] = true;
        emit ResolutionProposed(key, id, msg.sender);
    }

    function approveResolution(uint256 id) external nonReentrant {
        Resolution storage proposal = resolutions[id];
        bytes32 key = proposal.orderKey;
        _requireDisbursementAllowed(key);
        (bytes32 governanceContext, uint256 quorum) = _resolutionAuthority(key, msg.sender);
        if (
            id == 0 || activeResolution[key] != id || block.timestamp >= proposal.expiresAt || quorum < 2
                || proposal.governanceContext != governanceContext || resolutionApproved[id][msg.sender]
        ) revert InvalidResolutionApproval();
        resolutionApproved[id][msg.sender] = true;
        emit ResolutionApproved(id, msg.sender, ++proposal.approvals);
        if (proposal.approvals < quorum) return;

        Trade storage trade = trades[key];
        uint256 feesKept = _requireAllocation(key, trade, proposal.supplierAmount, proposal.buyerAmount, proposal.evidence);
        delete activeResolution[key];
        _closeTrade(trade, feesKept);
        if (proposal.supplierAmount != 0) asset.safeTransfer(trade.supplier, proposal.supplierAmount);
        if (proposal.buyerAmount != 0) asset.safeTransfer(trade.buyer, proposal.buyerAmount);
        emit DisputeSettled(key, proposal.supplierAmount, proposal.buyerAmount, feesKept, proposal.evidence);
    }

    /// @dev Governance can act on a dispute, or after the long stop once no ordinary route is left. Before the
    ///      origin release the signed policy says which fees are kept, and the supplier can receive at most the
    ///      goods principal. Payments use whole cents, because the accounts do.
    function _requireAllocation(
        bytes32 key,
        Trade storage trade,
        uint256 supplierAmount,
        uint256 buyerAmount,
        bytes32 evidence
    ) private view returns (uint256 feesKept) {
        bool open = trade.disputeEvidence != bytes32(0)
            || (block.timestamp > trade.policy.longStopAt && !_ordinaryRouteLeft(key, trade, buyerAmount));
        if (
            trade.phase == Phase.Unfunded || trade.phase == Phase.Closed || !open || evidence == bytes32(0)
                || supplierAmount % LaunchSettlementSchedule.USDC_BASE_UNITS_PER_CENT != 0
        ) revert InvalidAllocation();
        uint256 principal = trade.remaining;
        if (trade.phase == Phase.Locked) {
            feesKept = trade.policy.feesKeptBeforeOrigin;
            principal -= trade.fees;
        }
        bool exact = supplierAmount <= principal && buyerAmount == trade.remaining - feesKept - supplierAmount;
        if (!exact) revert InvalidAllocation();
    }

    /// @dev The buyer keeps every inspection that is still running. Silence that earned the payment pays the
    ///      supplier through the relayer, also after a review of a later issue. Only when the Oracle is lost can
    ///      governance execute that same result, and it cannot change it.
    function _ordinaryRouteLeft(bytes32 key, Trade storage trade, uint256 buyerAmount) private view returns (bool) {
        if (_earnedBySilence(key, trade)) return _orderOracleAvailable() || buyerAmount != 0;
        return trade.phase == Phase.InspectionOpen && trade.openCorrections == 0
            && block.timestamp < trade.inspectionEndsAt;
    }

    function _releaseFinal(bytes32 key, Trade storage trade, bool byExpiry) private {
        uint256 amount = trade.remaining;
        _closeTrade(trade, 0);
        asset.safeTransfer(trade.supplier, amount);
        emit FinalRelease(key, trade.supplier, amount, byExpiry);
    }

    function _closeTrade(Trade storage trade, uint256 feesKept) private {
        totalProtected -= trade.remaining;
        treasuryAccrued += feesKept;
        trade.remaining = 0;
        trade.phase = Phase.Closed;
    }

    /// @dev The full signed period passed, both companies agreed that silence accepts, and no issue from before
    ///      its end is under review. A hold for a later issue delays the payment and leaves it earned.
    function _earnedBySilence(bytes32 key, Trade storage trade) private view returns (bool) {
        return trade.phase == Phase.InspectionOpen && trade.silenceCounts && trade.disputeEvidence == bytes32(0)
            && openTimely[key] == 0 && _inspectionEnded(key, trade);
    }

    /// @dev No inspection time runs while a correction is open.
    function _inspectionEnded(bytes32 key, Trade storage trade) private view returns (bool) {
        return (trade.openCorrections == 0 ? block.timestamp : heldSince[key]) >= trade.inspectionEndsAt;
    }

    /// @dev Performance after the deadline counts only inside the cure period that proven notice started. A
    ///      notice proved after the performance cannot excuse it.
    function _onTime(bytes32 key, PerformanceMilestone milestone, uint256 deadline, uint256 performedAt)
        private view returns (bool)
    {
        if (performedAt == 0 || performedAt > block.timestamp) revert InvalidOrderEvidence();
        if (performedAt <= deadline) return true;
        uint256 cureSeconds = trades[key].policy.cureSeconds;
        uint256 noticedAt = deadlineNotices[key][milestone].provedAt;
        return noticedAt != 0 && cureSeconds != 0 && performedAt >= noticedAt && performedAt <= noticedAt + cureSeconds;
    }

    function _requireOrdinary(bytes32 key, Phase phase) internal view returns (Trade storage trade) {
        _requireDisbursementAllowed(key);
        trade = trades[key];
        if (trade.disputeEvidence != bytes32(0)) revert OrderDisputed();
        if (trade.openCorrections != 0) revert OrderUnderReview();
        if (trade.phase != phase) revert InvalidOrderState();
    }

    /// @dev Approvals apply to the order as it stood. Every fact recorded since makes them stale.
    function _resolutionAuthority(bytes32 key, address actor) private view returns (bytes32 context, uint256 quorum) {
        _requireAdministrator(actor);
        quorum = governanceApprovals();
        context = keccak256(
            abi.encode(
                governanceEpoch(),
                quorum,
                _globalProtectionGeneration(),
                recoveryRegistry.protection(ORDER_SCOPE, uint256(key)).generation,
                evidenceRevision[key]
            )
        );
    }
}
