// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DevelopmentVerifier} from "../src/DevelopmentVerifier.sol";

contract DevelopmentVerifierTest is Test {
    function test_always_succeeds() public {
        DevelopmentVerifier v = new DevelopmentVerifier();
        bytes32[] memory inputs = new bytes32[](1);
        inputs[0] = bytes32(uint256(123));
        assertTrue(v.verify(hex"00", inputs));
    }
}
