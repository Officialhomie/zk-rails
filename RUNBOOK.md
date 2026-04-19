# Invipay — Operations Runbook

## Deploy from scratch

### Prerequisites
- Foundry (`forge --version`)
- Nargo 1.0.0-beta.2 (`nargo --version`)
- Node.js ≥ 20
- Postgres (local or cloud) with `DATABASE_URL` set
- `.env` copied from `.env.example` and all vars filled in

### Steps

```bash
# 1. Install all dependencies
make install-deps

# 2. Build and test locally
make test

# 3. Deploy contracts to Base Sepolia
make deploy-sepolia

# 4. Record the printed addresses in deployments/base-sepolia.json
#    and update INVIPAY_COMMITMENTS_ADDRESS in apps/api/.env and packages/indexer/.env

# 5. Compile circuits and generate Barretenberg verifiers (Phase 1 gate)
cd packages/circuits/invipay_circuits && nargo compile && nargo codegen-verifier
cd packages/circuits/credit_batch        && nargo compile && nargo codegen-verifier
# Copy the generated Verifier.sol files to packages/contracts/src/verifiers/
# Then call PaymentEscrow.setReceiptVerifier(addr) and setCreditVerifier(addr)

# 6. Start the indexer
cd packages/indexer && node dist/index.js
```

---

## Generate a receipt proof (end-to-end)

```bash
# 1. Record a payment on-chain (via the API or directly via cast)
cast send $INVIPAY_COMMITMENTS_ADDRESS \
  "recordPayment(address,uint256,bytes32,address)" \
  $RECIPIENT $AMOUNT $COMMITMENT $OFFRAMP_TARGET \
  --rpc-url $BASE_SEPOLIA_RPC \
  --private-key $SENDER_KEY

# 2. Wait for the indexer to call submitRoot (watch logs: [indexer] leaf=N root=0x...)

# 3. Fetch the Merkle path
curl http://localhost:3001/path/0 > /tmp/merkle_path.json

# 4. Create the Prover.toml (fill in your private inputs + the fetched path)
cat > packages/circuits/invipay_circuits/Prover.toml << 'EOF'
sender_id    = "0x..."
recipient_id = "0x..."
amount       = "840000"
timestamp    = "1746000000"
salt         = "0xdeadbeef"
merkle_index = "0"
merkle_path  = [/* siblings from /tmp/merkle_path.json */]

[public]
commitment_root = "0x..."   # tree.root() from /tmp/merkle_path.json
amount_min      = "840000"
amount_max      = "840000"
ts_min          = "1746000000"
ts_max          = "1746000000"
EOF

# 5. Prove
cd packages/circuits/invipay_circuits && nargo prove

# 6. Settle on-chain
cast send $INVIPAY_COMMITMENTS_ADDRESS \
  "verifyReceipt(uint256,bytes32,bytes,bytes32[])" \
  0 $NULLIFIER $PROOF_BYTES "[$PUBLIC_INPUTS]" \
  --rpc-url $BASE_SEPOLIA_RPC \
  --private-key $RECIPIENT_KEY
```

---

## Generate a credit attestation proof

```bash
# Assemble Prover.toml with 50 slots (set active[i]=false and amount[i]=0 for padding)
# Then:
cd packages/circuits/credit_batch && nargo prove

# Submit on-chain:
cast send $INVIPAY_COMMITMENTS_ADDRESS \
  "consumeAttestation(bytes32,bytes,bytes32[])" \
  $NULLIFIER $PROOF_BYTES "[$PUBLIC_INPUTS]" \
  --rpc-url $BASE_SEPOLIA_RPC --private-key $PROVER_KEY
```

---

## Recover if the indexer falls behind

```bash
# 1. Check the current indexed block
psql $DATABASE_URL -c "SELECT last_block FROM indexer_state;"

# 2. Stop the indexer
pkill -f "node dist/index.js"

# 3. Restart — it replays from last_block automatically
cd packages/indexer && node dist/index.js

# 4. Confirm replay: indexer logs "[indexer] replayed N historic event(s)"
# 5. Confirm Merkle root is current:
curl http://localhost:3001/health | jq .root
cast call $INVIPAY_COMMITMENTS_ADDRESS "currentRoot()" --rpc-url $BASE_SEPOLIA_RPC
# Both must match.
```

---

## Rotate the encryption key

The preimage encryption key (`PREIMAGE_ENCRYPTION_KEY`) protects stored preimage blobs.
Rotation requires re-encrypting all existing blobs.

```bash
# 1. Generate a new 32-byte key
node -e "const {randomBytes} = require('crypto'); console.log(randomBytes(32).toString('hex'))"

# 2. Write a migration script that:
#    a. Reads all rows with encrypted_preimage IS NOT NULL
#    b. Decrypts with OLD_KEY, re-encrypts with NEW_KEY
#    c. Updates the DB rows
# See scripts/rotate-key.ts (to be written in Phase 2).

# 3. Swap OLD_KEY for NEW_KEY in .env and restart the indexer.
```

---

## Three most likely failure modes

### 1. `submitRoot` reverts with `NotOracle`

**Cause:** The oracle wallet address in the contract does not match `ORACLE_PRIVATE_KEY`.

**Fix:**
```bash
# Check the oracle address on-chain:
cast call $INVIPAY_COMMITMENTS_ADDRESS "rootOracle()" --rpc-url $BASE_SEPOLIA_RPC

# If it's wrong, call setRootOracle (owner-only in production):
cast send $INVIPAY_COMMITMENTS_ADDRESS "setRootOracle(address)" $NEW_ORACLE \
  --private-key $DEPLOYER_KEY --rpc-url $BASE_SEPOLIA_RPC
```

### 2. Merkle root mismatch (proof fails with `ProofInvalid`)

**Cause:** The indexer's in-memory tree diverged from the circuit's expected root.
Usually caused by a hash function mismatch (e.g., after a Nargo version bump).

**Fix:**
1. Run the Poseidon parity test: `make test-parity`
2. If it fails, find the divergence in `packages/circuits/invipay_circuits/src/main.nr`
   vs `packages/contracts/scripts/poseidon5.js`.
3. Pin Nargo to `1.0.0-beta.2` in both `Nargo.toml` files.
4. Rebuild the indexer's Merkle tree from scratch by resetting `last_block = 0` in Postgres
   and restarting the indexer.

### 3. `UnknownRoot` revert (proof references an expired root)

**Cause:** The proof was generated against a root that has since been evicted from the
30-slot ring buffer.

**Fix:** The prover must re-fetch the current Merkle path from the indexer and re-prove
against a recent root. The ring buffer keeps the last 30 roots; provers should always use
the most recent root available at proof generation time.

---

## Phase 2 — Paycrest, payments, and receipts

### Environment (Phase 2)

| Variable | Purpose |
|----------|---------|
| `PAYCREST_API_KEY` | Paycrest `API-Key` header (omit to use stub offramp in dev) |
| `PAYCREST_WEBHOOK_SECRET` | HMAC key for `X-Paycrest-Signature` on webhooks |
| `HMAC_SECRET` | Signs payer instructions (`/payments/initiate` returns `hmac`) |
| `INVIPAY_COMMITMENTS_ADDRESS` | `InvipayCommitments` contract (calldata `to` for `recordPayment`) |
| `OFFRAMP_ROUTER_ADDRESS` | Optional; defaults to `INVIPAY_COMMITMENTS_ADDRESS` for `offrampTarget` in calldata |
| `CNGN_ADDRESS` | Token for `decimals()` health check and chain config (required on testnets) |
| `INTERNAL_OFFRAMP_SECRET` | Shared secret for `POST /internal/trigger-offramp` |
| `OFFRAMP_CALLBACK_URL` | Indexer POST target after `ONCHAIN_CONFIRMED` (e.g. `http://localhost:8787/internal/trigger-offramp`) |
| `API_PUBLIC_URL` | Public base URL for receipt links and PDFs |

### Paycrest unavailable

New on-chain payments still settle into escrow; the API/offramp path may fail at quote or order creation. **Manual path:** inspect `payments` in Postgres, use Paycrest dashboard or support with the stored `offramp_id` / `reference` (correlation id), and update row state only after confirming funds with ops.

### Stuck payments (`ONCHAIN_PENDING` / `OFFRAMP_PENDING` > 10 minutes)

The API cron moves rows into `dead_letter_payments` and logs `stuck_payment_alert`.

```sql
SELECT * FROM payments WHERE state IN ('ONCHAIN_PENDING','OFFRAMP_PENDING') ORDER BY updated_at;
SELECT * FROM dead_letter_payments ORDER BY created_at DESC;
```

**Manual state fix (break glass):** after verifying on-chain or Paycrest status, update `payments.state` and append a row to `payment_transitions` with a clear `reason`. Prefer fixing root cause (indexer callback URL, oracle gas, Paycrest outage) before editing state.

### Base mainnet deploy

1. Deploy production **Barretenberg** verifiers; never point mainnet at `DevelopmentVerifier`.
2. Set `RECEIPT_VERIFIER_ADDRESS`, `CREDIT_VERIFIER_ADDRESS`, `ORACLE_ADDRESS`, `PRIVATE_KEY`.
3. Run `make deploy-mainnet` (uses `packages/contracts/script/DeployMainnet.s.sol`). The script reverts if the receipt or credit verifier bytecode matches `DevelopmentVerifier`.
4. Record addresses in `deployments/base-mainnet.json` and rotate `InvipayCommitments` owner via `Ownable2Step` (`acceptOwnership`) if the deployer account is not the long-term admin.
