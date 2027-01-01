// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {OrderSettlementPolicy} from "./OrderSettlementPolicy.sol";

/// @dev Recorded state and events of one funded order.
abstract contract OrderEscrowTypes {
    error InvalidOrderState();
    error InvalidOrderEvidence();
    error InvalidAcceptance();
    error InvalidDisputeAuthorization();
    error InspectionPeriodEnded();
    error OrderDisputed();
    error OrderUnderReview();
    error InvalidAllocation();
    error ActiveResolutionExists();
    error RefundNotAvailable();

    enum Phase {
        Unfunded,
        Locked,
        OriginReleased,
        InspectionOpen,
        Closed
    }

    enum PerformanceMilestone {
        OriginCustody,
        Dispatch,
        Delivery
    }

    /// @dev A finished review is final, so one correction can never be held or reviewed twice.
    enum CorrectionReview {
        None,
        Open,
        Finished
    }

    /// @dev What a finished review says about the evidence that the buyer is reviewing.
    enum ReplacementKind {
        Unchanged,
        Delivery,
        Loss
    }

    /// @dev New evidence for the buyer to review. Every other field is zero when the kind is Unchanged.
    struct Replacement {
        ReplacementKind kind;
        /// The signed requirements for this kind of evidence, so arrival and loss are never confused.
        bytes32 signedRequirements;
        bytes32 evidence;
        /// Proof that the buyer was told about the new evidence and its deadline.
        bytes32 notice;
        uint64 verifiedNetGrams;
        /// When the goods arrived, or when they were lost.
        uint64 happenedAt;
    }

    struct DeadlineNotice {
        uint256 provedAt;
        bytes32 evidence;
    }

    struct Trade {
        address buyer;
        address supplier;
        uint64 revision;
        Phase phase;
        uint256 firstTranche;
        uint256 finalTranche;
        uint256 fees;
        uint256 remaining;
        uint64 handedOverAt;
        uint64 dispatchedAt;
        uint64 inspectionOpenedAt;
        uint64 inspectionEndsAt;
        bool silenceCounts;
        bytes32 deliveryEvidence;
        uint64 openCorrections;
        uint64 correctionCount;
        bytes32 disputeEvidence;
        OrderSettlementPolicy.Terms policy;
    }

    struct Resolution {
        bytes32 orderKey;
        bytes32 evidence;
        bytes32 governanceContext;
        uint256 supplierAmount;
        uint256 buyerAmount;
        uint256 expiresAt;
        uint256 approvals;
    }

    event OrderFunded(bytes32 indexed key, bytes32 indexed agreement, bytes32 indexed policy, uint256 amount);
    event OriginReleased(
        bytes32 indexed key,
        address indexed supplier,
        uint256 principal,
        uint256 fees,
        bytes32 evidence,
        uint64 handedOverAt
    );
    event DispatchConfirmed(bytes32 indexed key, bytes32 evidence, uint64 dispatchedAt);
    event DeadlineNoticeProved(
        bytes32 indexed key, PerformanceMilestone indexed milestone, uint256 cureDeadline, bytes32 evidence
    );
    event InspectionOpened(
        bytes32 indexed key,
        uint256 openedAt,
        uint256 expiresAt,
        bytes32 evidence,
        bytes32 notice,
        uint64 deliveredAt,
        bool silenceCounts
    );
    event LossReviewOpened(
        bytes32 indexed key,
        uint256 openedAt,
        uint256 expiresAt,
        bytes32 evidence,
        bytes32 notice,
        uint64 lostAt,
        bool silenceCounts
    );
    event CorrectionHeld(bytes32 indexed key, bytes32 correction);
    event CorrectionResolved(
        bytes32 indexed key,
        bytes32 correction,
        bytes32 review,
        ReplacementKind kind,
        bytes32 evidence,
        bytes32 notice,
        uint64 happenedAt,
        uint256 inspectionEndsAt,
        bool silenceCounts
    );
    event DisputeProtected(bytes32 indexed key, address indexed raisedBy, bytes32 evidence);
    event FinalRelease(bytes32 indexed key, address indexed supplier, uint256 amount, bool byExpiry);
    event UnperformedOrderRefunded(
        bytes32 indexed key, address indexed buyer, uint256 amount, uint256 feesKept, bytes32 evidence
    );
    event ResolutionProposed(bytes32 indexed key, uint256 indexed id, address indexed proposer);
    event ResolutionApproved(uint256 indexed id, address indexed approver, uint256 approvals);
    event DisputeSettled(
        bytes32 indexed key, uint256 supplierAmount, uint256 buyerAmount, uint256 feesKept, bytes32 resolution
    );
}
