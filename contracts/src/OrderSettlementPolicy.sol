// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @dev Typed commercial policy for a single order. The funded trade binds this hash to the
///      readable agreement and both parties. Deployment limits are supplied by the escrow.
library OrderSettlementPolicy {
    error InvalidPolicy();

    bytes32 internal constant TYPEHASH = keccak256(
        "OrderSettlementPolicy(uint64 fundingExpiresAt,uint64 originHandoverBy,uint64 dispatchBy,uint64 deliveryBy,"
        "uint64 longStopAt,uint64 minimumNetGrams,uint64 maximumNetGrams,uint32 inspectionSeconds,uint32 cureSeconds,bool allowsDeemedAcceptance,"
        "uint32 reinspectionSeconds,bool allowsOriginRefund,uint64 feesKeptBeforeOrigin,"
        "bytes32 originEvidenceHash,bytes32 destinationEvidenceHash)"
    );
    /// @dev Adds the delivery term and the loss remedy to an earlier policy. An order signed before these
    ///      existed keeps its own hash, so its signatures stay valid.
    bytes32 internal constant DELIVERY_TYPEHASH = keccak256(
        "OrderSettlementDeliveryPolicy(bytes32 basePolicyHash,uint8 deliveryTerm,uint32 lossReviewSeconds,bytes32 lossEvidenceHash)"
    );
    /// @dev FCA, FOB, CIP and CIF, in this order from 1.
    uint8 private constant LAST_DELIVERY_TERM = 4;

    struct Terms {
        uint64 fundingExpiresAt;
        uint64 originHandoverBy;
        uint64 dispatchBy;
        uint64 deliveryBy;
        uint64 longStopAt;
        uint64 minimumNetGrams;
        uint64 maximumNetGrams;
        uint32 inspectionSeconds;
        uint32 cureSeconds;
        bool allowsDeemedAcceptance;
        /// Inspection time after a material correction to the delivery. Zero means silence never counts then.
        uint32 reinspectionSeconds;
        /// Whether the buyer is refunded when the supplier never hands the goods over.
        bool allowsOriginRefund;
        /// Fees kept if the order ends before the origin release, in token base units.
        uint64 feesKeptBeforeOrigin;
        /// The Incoterm that says when the supplier has delivered. Zero is the earlier policy, which pays on a
        /// verified weight range. A later policy keeps the weight as a record and pays on verified delivery of
        /// the agreed scope.
        uint8 deliveryTerm;
        /// Time for the buyer to challenge the documents of a total loss after risk passed. Zero means that no
        /// loss review was signed.
        uint32 lossReviewSeconds;
        bytes32 originEvidenceHash;
        bytes32 destinationEvidenceHash;
        bytes32 lossEvidenceHash;
    }

    struct Limits {
        uint64 maxFundingLeadSeconds;
        uint64 maxTradeSeconds;
        uint32 minInspectionSeconds;
        uint32 maxInspectionSeconds;
        uint32 maxCureSeconds;
        bool permitsDeemedAcceptance;
        bool permitsOriginRefund;
    }

    function validate(Terms memory terms, Limits memory limits, uint256 fundedAt) internal pure {
        if (
            terms.fundingExpiresAt <= fundedAt || terms.fundingExpiresAt >= terms.originHandoverBy
                || terms.originHandoverBy > terms.dispatchBy || terms.dispatchBy >= terms.deliveryBy
                || terms.deliveryBy >= terms.longStopAt
        ) revert InvalidPolicy();
        if (
            uint256(terms.fundingExpiresAt) - fundedAt > limits.maxFundingLeadSeconds
                || uint256(terms.longStopAt) - fundedAt > limits.maxTradeSeconds || terms.inspectionSeconds == 0
                || terms.inspectionSeconds < limits.minInspectionSeconds
                || terms.inspectionSeconds > limits.maxInspectionSeconds || terms.cureSeconds > limits.maxCureSeconds
                || (terms.allowsDeemedAcceptance && !limits.permitsDeemedAcceptance)
                || (terms.allowsOriginRefund && !limits.permitsOriginRefund)
                || (terms.reinspectionSeconds != 0
                    && (!terms.allowsDeemedAcceptance || terms.reinspectionSeconds < limits.minInspectionSeconds
                        || terms.reinspectionSeconds > limits.maxInspectionSeconds)) || terms.minimumNetGrams == 0
                || terms.minimumNetGrams > terms.maximumNetGrams || terms.originEvidenceHash == bytes32(0)
                || terms.destinationEvidenceHash == bytes32(0)
        ) revert InvalidPolicy();

        bool reviewsLoss = terms.lossReviewSeconds != 0;
        if (
            terms.deliveryTerm > LAST_DELIVERY_TERM || reviewsLoss != (terms.lossEvidenceHash != bytes32(0))
                || (reviewsLoss
                    && (terms.deliveryTerm == 0 || terms.lossReviewSeconds < limits.minInspectionSeconds
                        || terms.lossReviewSeconds > limits.maxInspectionSeconds
                        || terms.longStopAt - terms.deliveryBy < terms.lossReviewSeconds))
        ) revert InvalidPolicy();

        // A planned last-day delivery still leaves the full inspection and cure periods available.
        uint256 afterDelivery = uint256(terms.longStopAt) - uint256(terms.deliveryBy);
        if (afterDelivery < terms.inspectionSeconds || afterDelivery < terms.cureSeconds) revert InvalidPolicy();
    }

    /// @dev Whether the verified weight allows payment. An order with a delivery term needs a recorded weight,
    ///      but its evidence says whether the agreed scope is complete, so a weight never decides it.
    function covers(Terms storage terms, uint64 verifiedNetGrams) internal view returns (bool) {
        if (terms.deliveryTerm != 0) return verifiedNetGrams != 0;
        return verifiedNetGrams >= terms.minimumNetGrams && verifiedNetGrams <= terms.maximumNetGrams;
    }

    function hash(Terms memory terms) internal pure returns (bytes32) {
        bytes32 base = _baseHash(terms);
        if (terms.deliveryTerm == 0) return base;
        return keccak256(
            abi.encode(DELIVERY_TYPEHASH, base, terms.deliveryTerm, terms.lossReviewSeconds, terms.lossEvidenceHash)
        );
    }

    function _baseHash(Terms memory terms) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TYPEHASH,
                terms.fundingExpiresAt,
                terms.originHandoverBy,
                terms.dispatchBy,
                terms.deliveryBy,
                terms.longStopAt,
                terms.minimumNetGrams,
                terms.maximumNetGrams,
                terms.inspectionSeconds,
                terms.cureSeconds,
                terms.allowsDeemedAcceptance,
                terms.reinspectionSeconds,
                terms.allowsOriginRefund,
                terms.feesKeptBeforeOrigin,
                terms.originEvidenceHash,
                terms.destinationEvidenceHash
            )
        );
    }
}
