// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IVerifier} from "./IVerifier.sol";

/// @dev Local / testnet stand-in. Always returns true. **Do not use in production.**
contract DevelopmentVerifier is IVerifier {
    event ProofVerified(bytes32 publicInputRoot, uint256 when);

    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external returns (bool ok) {
        proof;
        bytes32 root = publicInputs.length > 0 ? publicInputs[0] : bytes32(0);
        emit ProofVerified(root, block.timestamp);
        return true;
    }
}
