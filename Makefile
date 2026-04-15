# =============================================================================
# Invipay — root Makefile
# =============================================================================
#
# Targets:
#   make build            — build all packages (Turborepo)
#   make test             — run all tests (Foundry + Nargo + TypeScript)
#   make test-contracts   — forge test -vvv
#   make test-circuits    — nargo test in both circuit packages
#   make test-parity      — Poseidon parity canary (requires --ffi + circomlibjs)
#   make gas-report       — forge test --gas-report → GAS_COSTS.md
#   make deploy-sepolia   — deploy contracts to Base Sepolia
#   make deploy-mainnet   — deploy InvipayCommitments to Base mainnet (production verifiers only)
#   make prove-receipt    — generate a receipt proof for a given leaf index
#   make prove-credit     — generate a credit attestation proof

.PHONY: build test test-contracts test-circuits test-parity gas-report \
        deploy-sepolia deploy-mainnet prove-receipt prove-credit install-deps

# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------

# Load .env if present (non-fatal).
-include .env
export

BASE_SEPOLIA_RPC ?= https://sepolia.base.org
CIRCUIT_RECEIPT  := packages/circuits/invipay_circuits
CIRCUIT_CREDIT   := packages/circuits/credit_batch
CONTRACTS        := packages/contracts

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

build:
	pnpm build

# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

test: test-contracts test-circuits

test-contracts:
	@echo "=== Foundry tests ==="
	cd $(CONTRACTS) && forge test -vvv

test-circuits:
	@echo "=== Circuit: invipay_circuits ==="
	cd $(CIRCUIT_RECEIPT) && nargo test
	@echo "=== Circuit: credit_batch ==="
	cd $(CIRCUIT_CREDIT)  && nargo test

# Poseidon parity canary — requires Node.js + circomlibjs installed.
# Run once after first setup: cd packages/contracts && npm install circomlibjs
test-parity:
	@echo "=== Poseidon parity (vm.ffi) ==="
	cd $(CONTRACTS) && forge test --profile parity --match-test test_poseidon -vvv

# Gas baseline — output is saved to GAS_COSTS.md for tracking.
gas-report:
	@echo "=== Gas report ==="
	cd $(CONTRACTS) && forge test --gas-report 2>&1 | tee GAS_COSTS.md
	@echo "GAS_COSTS.md updated."

# ---------------------------------------------------------------------------
# Deploy
# ---------------------------------------------------------------------------

# Required env vars:  PRIVATE_KEY  ORACLE_ADDRESS  BASE_SEPOLIA_RPC
# Optional:           MINT_RECIPIENT  BASESCAN_API_KEY
deploy-sepolia:
	@echo "=== Deploying to Base Sepolia ==="
	cd $(CONTRACTS) && forge script script/Deploy.s.sol \
		--rpc-url $(BASE_SEPOLIA_RPC) \
		--private-key $(PRIVATE_KEY) \
		--broadcast \
		$(if $(BASESCAN_API_KEY),--verify --etherscan-api-key $(BASESCAN_API_KEY),) \
		-vvvv

# Base mainnet — requires production verifiers (not DevelopmentVerifier).
# Env: PRIVATE_KEY, ORACLE_ADDRESS, RECEIPT_VERIFIER_ADDRESS, CREDIT_VERIFIER_ADDRESS
# Optional: CNGN_ADDRESS (defaults to canonical Base cNGN)
BASE_MAINNET_RPC ?= https://mainnet.base.org

deploy-mainnet:
	@echo "=== Deploying InvipayCommitments to Base mainnet ==="
	cd $(CONTRACTS) && forge script script/DeployMainnet.s.sol \
		--rpc-url $(BASE_MAINNET_RPC) \
		--private-key $(PRIVATE_KEY) \
		--broadcast \
		$(if $(BASESCAN_API_KEY),--verify --etherscan-api-key $(BASESCAN_API_KEY),) \
		-vvvv

# ---------------------------------------------------------------------------
# ZK proving
# ---------------------------------------------------------------------------

# prove-receipt: generate a receipt proof for LEAF_INDEX.
# Usage: make prove-receipt LEAF_INDEX=0 INDEXER_URL=http://localhost:3001
LEAF_INDEX   ?= 0
INDEXER_URL  ?= http://localhost:3001

prove-receipt:
	@echo "=== Receipt proof for leaf $(LEAF_INDEX) ==="
	@echo "Fetching Merkle path from $(INDEXER_URL)/path/$(LEAF_INDEX) ..."
	@curl -sf $(INDEXER_URL)/path/$(LEAF_INDEX) | tee /tmp/merkle_path.json
	@echo ""
	@echo "Run nargo prove inside $(CIRCUIT_RECEIPT) with the fetched path."
	@echo "See RUNBOOK.md §'Generate a receipt proof' for the full command."

prove-credit:
	@echo "=== Credit attestation proof ==="
	@echo "Assemble batch inputs and run: cd $(CIRCUIT_CREDIT) && nargo prove"
	@echo "See RUNBOOK.md §'Generate a credit attestation proof'."

# ---------------------------------------------------------------------------
# Dependency setup
# ---------------------------------------------------------------------------

install-deps:
	pnpm install
	cd $(CONTRACTS) && npm install circomlibjs
	@echo "Deps installed. Remember to set PREIMAGE_ENCRYPTION_KEY in .env"
