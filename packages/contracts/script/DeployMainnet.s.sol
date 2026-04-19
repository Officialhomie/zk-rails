// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {InvipayCommitments} from "../src/InvipayCommitments.sol";
import {DevelopmentVerifier} from "../src/DevelopmentVerifier.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @notice Base mainnet deployment — refuses DevelopmentVerifier as production receipt/credit verifier.
contract DeployMainnetScript is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address oracle = vm.envAddress("ORACLE_ADDRESS");
        address receiptVerifier = vm.envAddress("RECEIPT_VERIFIER_ADDRESS");
        address creditVerifier = vm.envAddress("CREDIT_VERIFIER_ADDRESS");
        address cngn = vm.envOr("CNGN_ADDRESS", 0x46C85152bFe9f96829aA94755D9f915F9B10EF5F);

        require(receiptVerifier != address(0) && creditVerifier != address(0), "verifier addresses required");

        DevelopmentVerifier probe = new DevelopmentVerifier();
        bytes32 probeHash;
        bytes32 receiptHash;
        bytes32 creditHash;
        assembly {
            probeHash := extcodehash(probe)
            receiptHash := extcodehash(receiptVerifier)
            creditHash := extcodehash(creditVerifier)
        }
        require(probeHash != receiptHash && probeHash != creditHash, "DevelopmentVerifier not allowed on mainnet");

        vm.startBroadcast(pk);

        InvipayCommitments invipay = new InvipayCommitments(cngn, receiptVerifier, creditVerifier, oracle);
        console2.log("InvipayCommitments:", address(invipay));
        console2.log("cNGN token:        ", cngn);
        console2.log("Oracle:           ", oracle);

        vm.stopBroadcast();

        uint8 decimals = IERC20Metadata(cngn).decimals();
        console2.log("cNGN decimals:    ", decimals);

        console2.log("\n--- deployment summary (copy to deployments/base-mainnet.json) ---");
        console2.log("{");
        console2.log('  "network": "base-mainnet",');
        console2.log('  "cNGN": "%s",', cngn);
        console2.log('  "receiptVerifier": "%s",', receiptVerifier);
        console2.log('  "creditVerifier": "%s",', creditVerifier);
        console2.log('  "invipayCommitments": "%s",', address(invipay));
        console2.log('  "oracle": "%s",', oracle);
        console2.log('  "cngnDecimals": %s', decimals);
        console2.log("}");
    }
}
