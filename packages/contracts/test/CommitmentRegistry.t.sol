// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {CommitmentRegistry} from "../src/CommitmentRegistry.sol";

contract CommitmentRegistryTest is Test {
    CommitmentRegistry internal registry;

    function setUp() public {
        registry = new CommitmentRegistry();
    }

    function test_register_increments_id_and_stores_commitment() public {
        bytes32 c = keccak256(" preimage ");
        uint256 id = registry.registerCommitment(c);
        assertEq(id, 0);
        assertEq(registry.nextId(), 1);
        assertEq(registry.commitments(0), c);
    }
}
