// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {InvipayCommitments} from "../src/InvipayCommitments.sol";
import {DevelopmentVerifier} from "../src/DevelopmentVerifier.sol";
import {CommitmentRegistry} from "../src/CommitmentRegistry.sol";

/// @notice Minimal mock ERC-20 for Invipay testnet use only.
contract MockInvipayToken {
    string  public name     = "Mock Invipay";
    string  public symbol   = "INVIPAY";
    uint8   public decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply    += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "insufficient balance");
        require(allowance[from][msg.sender] >= amount, "insufficient allowance");
        balanceOf[from] -= amount;
        allowance[from][msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Full Phase 1 deployment script.
///
/// Usage (Base Sepolia):
///   forge script script/Deploy.s.sol \
///     --rpc-url $BASE_SEPOLIA_RPC \
///     --private-key $PRIVATE_KEY \
///     --broadcast \
///     --verify \
///     --etherscan-api-key $BASESCAN_API_KEY \
///     -vvvv
///
/// Required env vars (set in .env):
///   PRIVATE_KEY          — deployer private key (no 0x prefix)
///   ORACLE_ADDRESS       — address of the indexer oracle wallet
///   MINT_RECIPIENT       — address to receive initial mock Invipay tokens (optional)
///
/// After deployment:
///   1. Record all contract addresses in deployments/base-sepolia.json
///   2. Set COMMITMENT_REGISTRY_ADDRESS and INVIPAY_COMMITMENTS_ADDRESS in apps/api/.env
///   3. Fund the oracle wallet with Base Sepolia ETH for gas
///   4. Start the indexer — it will call submitRoot after the first recordPayment
contract DeployScript is Script {
    function run() external {
        uint256 pk             = vm.envUint("PRIVATE_KEY");
        address oracle         = vm.envOr("ORACLE_ADDRESS", address(0));
        address mintRecipient  = vm.envOr("MINT_RECIPIENT",  address(0));

        // If no oracle address provided, use the deployer as oracle (dev only).
        if (oracle == address(0)) {
            oracle = vm.addr(pk);
            console2.log("Warning: using deployer as oracle - replace before mainnet");
        }

        vm.startBroadcast(pk);

        // 1. Mock settlement token (testnet only — replace with production token on mainnet).
        MockInvipayToken mockToken = new MockInvipayToken();
        console2.log("MockInvipayToken:     ", address(mockToken));

        // Mint 10_000_000 tokens to the specified recipient for end-to-end testing.
        if (mintRecipient != address(0)) {
            mockToken.mint(mintRecipient, 10_000_000 * 1e18);
            console2.log("Minted 10M tokens to:", mintRecipient);
        }

        // 2. Development verifiers (Phase 0–1 only — always returns true).
        DevelopmentVerifier receiptVerifier = new DevelopmentVerifier();
        DevelopmentVerifier creditVerifier  = new DevelopmentVerifier();
        console2.log("ReceiptVerifier:      ", address(receiptVerifier));
        console2.log("CreditVerifier:       ", address(creditVerifier));

        // 3. Unified commitments contract.
        InvipayCommitments invipay = new InvipayCommitments(
            address(mockToken),
            address(receiptVerifier),
            address(creditVerifier),
            oracle
        );
        console2.log("InvipayCommitments:   ", address(invipay));
        console2.log("Oracle:               ", oracle);

        // 4. Legacy CommitmentRegistry (Phase 0 only — kept for test compatibility).
        CommitmentRegistry registry = new CommitmentRegistry();
        console2.log("CommitmentRegistry:   ", address(registry));

        vm.stopBroadcast();

        // Print summary block for copy-paste into deployments/base-sepolia.json
        console2.log("\n--- deployment summary ---");
        console2.log("{");
        console2.log("  \"network\": \"base-sepolia\",");
        console2.log("  \"mockInvipayToken\":      \"%s\",", address(mockToken));
        console2.log("  \"receiptVerifier\":       \"%s\",", address(receiptVerifier));
        console2.log("  \"creditVerifier\":        \"%s\",", address(creditVerifier));
        console2.log("  \"invipayCommitments\":    \"%s\",", address(invipay));
        console2.log("  \"commitmentRegistry\":    \"%s\"",  address(registry));
        console2.log("}");
    }
}
