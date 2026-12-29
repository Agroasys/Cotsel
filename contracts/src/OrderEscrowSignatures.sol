// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev EIP-712 domain and the messages a company signs after funding. Each message names the funded
///      agreement, so it cannot act on another order, deployment or chain.
abstract contract OrderEscrowSignatures {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Cotsel Order Escrow");
    bytes32 private constant VERSION_HASH = keccak256("2");
    bytes32 private constant ACCEPTANCE_TYPEHASH = keccak256(
        "OrderAcceptance(bytes32 orderKey,bytes32 fundedAgreement,bytes32 deliveryEvidence,uint64 inspectionOpenedAt,uint64 expiresAt)"
    );
    bytes32 private constant DISPUTE_TYPEHASH =
        keccak256("OrderDispute(bytes32 orderKey,bytes32 fundedAgreement,bytes32 evidence,uint64 expiresAt)");

    function _hashTypedDataV4(bytes32 structHash) internal view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _acceptanceDigest(
        bytes32 key,
        bytes32 agreement,
        bytes32 deliveryEvidence,
        uint64 openedAt,
        uint64 expiresAt
    )
        internal
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(ACCEPTANCE_TYPEHASH, key, agreement, deliveryEvidence, openedAt, expiresAt)));
    }

    function _disputeDigest(bytes32 key, bytes32 agreement, bytes32 evidence, uint64 expiresAt)
        internal
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(DISPUTE_TYPEHASH, key, agreement, evidence, expiresAt)));
    }

    function _consented(address party, bytes32 digest, bytes calldata signature) internal pure returns (bool) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == party;
    }
}
