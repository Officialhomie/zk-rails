// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Append-only registry of payment commitments. Merkle aggregation is computed off-chain (indexer).
contract CommitmentRegistry {
    uint256 public nextId;

    mapping(uint256 id => bytes32 commitment) public commitments;

    event CommitmentRegistered(uint256 indexed id, bytes32 indexed commitment, address indexed submitter);

    /// @param commitment Pedersen (or Poseidon) hash of private preimage fields, per circuit spec.
    function registerCommitment(bytes32 commitment) external returns (uint256 id) {
        id = nextId++;
        commitments[id] = commitment;
        emit CommitmentRegistered(id, commitment, msg.sender);
    }
}
