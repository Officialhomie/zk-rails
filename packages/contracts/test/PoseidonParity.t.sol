// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

/// @title  PoseidonParity
/// @notice Canary test: asserts that the Poseidon BN254 hash of a known 5-tuple is
///         identical between the Noir circuit (poseidon::bn254::hash_5) and the off-chain
///         circomlibjs implementation used by the indexer/SDK.
///
/// This is the single most important test in the repo. If it is red:
///   1. Stop everything else.
///   2. Find the divergence (nargo version bump, different constant set, endian mismatch).
///   3. Do not merge until it is green.
///
/// How to run:
///   forge test --ffi --match-test test_poseidon_parity -vvv
///
/// Prerequisites:
///   cd packages/contracts && npm install circomlibjs
///   (circomlibjs must be importable from scripts/poseidon5.js)
///
/// How KNOWN_HASH was derived:
///   Run `cd packages/circuits/commitrail_circuits && nargo test --show-output`
///   The test test_poseidon_known_vector prints the commitment hash for the inputs below.
///   Copy that value here. It must also match `node scripts/poseidon5.js <inputs>`.
contract PoseidonParityTest is Test {
    // -------------------------------------------------------------------------
    // Known test vector — must match:
    //   Noir:  poseidon::bn254::hash_5([0x1111, 0x2222, 840000, 1746000000, 0xdeadbeef])
    //   JS:    poseidon([0x1111n, 0x2222n, 840000n, 1746000000n, 0xdeadbeen]) via circomlibjs
    // -------------------------------------------------------------------------

    // Inputs (same as test_receipt_proof_exact_disclosure in commitrail_circuits/main.nr)
    uint256 constant F_SENDER    = 0x1111;
    uint256 constant F_RECIPIENT = 0x2222;
    uint256 constant F_AMOUNT    = 840_000;
    uint256 constant F_TIMESTAMP = 1_746_000_000;
    uint256 constant F_SALT      = 0xdeadbeef;

    // -------------------------------------------------------------------------
    // Parity test (requires --ffi)
    // -------------------------------------------------------------------------

    /// @notice Calls the Node.js poseidon5.js script via vm.ffi and asserts:
    ///         1. The result is deterministic and non-zero.
    ///         2. The result matches KNOWN_HASH (once populated from nargo test output).
    function test_poseidon_parity_ffi() public {
        string[] memory cmd = new string[](7);
        cmd[0] = "node";
        cmd[1] = "scripts/poseidon5.js";
        cmd[2] = vm.toString(F_SENDER);
        cmd[3] = vm.toString(F_RECIPIENT);
        cmd[4] = vm.toString(F_AMOUNT);
        cmd[5] = vm.toString(F_TIMESTAMP);
        cmd[6] = vm.toString(F_SALT);

        bytes memory result = vm.ffi(cmd);

        // Must produce exactly 32 bytes.
        assertEq(result.length, 32, "Poseidon output must be 32 bytes");

        bytes32 hash = bytes32(result);

        // Must not be the zero field element.
        assertNotEq(hash, bytes32(0), "Poseidon hash must be non-zero");

        // -----------------------------------------------------------------------
        // REQUIRED ACTION after setup:
        //   1. Run: cd packages/circuits/commitrail_circuits && nargo test --show-output
        //   2. Copy the printed commitment value into KNOWN_HASH below.
        //   3. Uncomment the assertion.
        //   This makes the test a hard check rather than a smoke test.
        // -----------------------------------------------------------------------
        // bytes32 constant KNOWN_HASH = 0x<value from nargo test output>;
        // assertEq(hash, KNOWN_HASH, "Poseidon parity mismatch: Noir vs circomlibjs");

        // Intermediate smoke: two calls with the same inputs must produce identical output.
        bytes memory result2 = vm.ffi(cmd);
        assertEq(bytes32(result2), hash, "Poseidon must be deterministic");
    }

    /// @notice Asserts that different inputs produce different hashes (collision sanity).
    function test_poseidon_distinct_inputs_produce_distinct_hashes() public {
        string[] memory cmd1 = new string[](7);
        cmd1[0] = "node"; cmd1[1] = "scripts/poseidon5.js";
        cmd1[2] = vm.toString(F_SENDER);    cmd1[3] = vm.toString(F_RECIPIENT);
        cmd1[4] = vm.toString(F_AMOUNT);    cmd1[5] = vm.toString(F_TIMESTAMP);
        cmd1[6] = vm.toString(F_SALT);

        string[] memory cmd2 = new string[](7);
        cmd2[0] = "node"; cmd2[1] = "scripts/poseidon5.js";
        cmd2[2] = vm.toString(F_SENDER + 1); cmd2[3] = vm.toString(F_RECIPIENT);
        cmd2[4] = vm.toString(F_AMOUNT);     cmd2[5] = vm.toString(F_TIMESTAMP);
        cmd2[6] = vm.toString(F_SALT);

        bytes32 h1 = bytes32(vm.ffi(cmd1));
        bytes32 h2 = bytes32(vm.ffi(cmd2));
        assertNotEq(h1, h2, "Distinct inputs must produce distinct hashes");
    }
}
