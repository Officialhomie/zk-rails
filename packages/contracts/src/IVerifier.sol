// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Pluggable zk proof verifier (replace with Barretenberg-generated verifier in production).
interface IVerifier {
    /// @param proof Opaque proof bytes from the proving system.
    /// @param publicInputs ABI-encoded or flattened public inputs (hash, fields) expected by the circuit.
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external returns (bool ok);
}
