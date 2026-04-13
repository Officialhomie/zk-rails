# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Root (Turborepo)
pnpm build          # build all packages/apps
pnpm dev            # run all apps in parallel (watch mode)
pnpm test           # run all tests
pnpm lint           # lint all packages

# Single package (from root)
pnpm --filter @commitrail/api dev
pnpm --filter @commitrail/api test

# Smart contracts (packages/contracts)
forge build
forge test -vvv
forge test --match-test testFunctionName -vvv

# ZK circuits (packages/circuits) — run from the circuit directory
cd packages/circuits/commitrail_circuits && nargo test
cd packages/circuits/credit_batch && nargo test

# TypeScript type-check a package
cd apps/api && npx tsc --noEmit
```

## Architecture

Commitrail (product name: **cNGN Rails**) is a private settlement layer for African SMEs. Businesses collect in cNGN, cash out to Naira via offramp partners, and every payment silently mints a verifiable ZK trust record spendable as a receipt, credit attestation, or compliance proof — without exposing the full payment graph.

Full product roadmap: [docs/roadmap-cngn-rails.md](docs/roadmap-cngn-rails.md).

### Monorepo layout

| Path | Package | Role |
|------|---------|------|
| `apps/api` | `@commitrail/api` | Hono HTTP API |
| `apps/web` | `@commitrail/web` | React/Vite merchant PWA console |
| `apps/wa-bot` | `@commitrail/wa-bot` | WhatsApp adapter (Phase 3) |
| `apps/agent` | `@commitrail/agent` | Reconciliation/attestation bot (Phase 5+) |
| `packages/contracts` | `@commitrail/contracts` | Foundry + Solidity on Base/Base Sepolia |
| `packages/circuits` | — | Noir ZK circuits (receipt proofs, credit attestation) |
| `packages/shared` | `@commitrail/shared` | Zod env schema + shared types |
| `packages/zk-sdk` | `@commitrail/zk-sdk` | Witness helpers for Barretenberg prover |
| `packages/offramp` | `@commitrail/offramp` | Fiat payout router (cNGN → Naira) |
| `packages/indexer` | `@commitrail/indexer` | Chain event indexer (viem + Postgres) |

### Data flow

```
Sender
  └─ PaymentEscrow.createEscrow(cNGN, amount, commitment, offrampTarget)
       → cNGN locked in escrow
       → CommitmentRegistry.registerCommitment(hash)   ← indexed by Indexer → Merkle tree

Recipient (off-chain)
  └─ fetches Merkle path from Indexer API
  └─ nargo prove → receipt proof (Barretenberg)
  └─ PaymentEscrow.settleEscrow(proof, nullifier, publicInputs)
       → IVerifier.verify(proof) ✓
       → nullifier burned
       → OfframpRouter → Paycrest/Azza → Naira in bank
```

### Contracts (`packages/contracts/src/`)

- **CommitmentRegistry.sol** — append-only log; `registerCommitment(bytes32)` returns a monotonic ID. History is immutable; changes require a migration.
- **PaymentEscrow.sol** — locks cNGN, registers commitment, settles on ZK receipt proof. Contains a nullifier set to prevent proof replay. `offrampTarget` field routes settled cNGN directly to `OfframpRouter` for atomic Naira payout. `setReceiptVerifier` swaps in the production Barretenberg verifier without redeploying escrow state.
- **IVerifier.sol** — pluggable interface; `verify(proof, publicInputs)`.
- **DevelopmentVerifier.sol** — always returns `true`; Phase 0 only, never production.

### ZK circuits (`packages/circuits/`)

Both circuits use **Poseidon** (`poseidon::bn254::hash_5`) — SNARK-native, ~3× fewer constraints than Pedersen. Commitment field ordering must match off-chain hashing: `(sender_id, recipient_id, amount, timestamp, salt)`.

**`commitrail_circuits/main.nr` — receipt proof with selective disclosure**

Private: full preimage + Merkle path. Public: `commitment_root`, `amount_min`, `amount_max`, `ts_min`, `ts_max`.

The verifier learns only that a payment with amount in `[min, max]` and timestamp in `[ts_min, ts_max]` is a leaf of the registry's Merkle tree. Set `min == max` for exact amount disclosure (supplier receipt); use a wide range to attest "a large payment happened this month" to a lender without revealing the figure.

**`credit_batch/main.nr` — aggregate attestation over 50 payment slots**

Private: 50-slot arrays of preimages + Merkle paths + `active[bool; 50]` mask. Public: `commitment_root`, `threshold`, `window_start`, `window_end`.

Key invariants enforced in-circuit:
- Inactive slots must carry `amount == 0` (no silent padding value)
- Sum accumulated in `u128` — no Field-arithmetic overflow
- Every active slot proven against the shared `commitment_root` via Merkle inclusion

Produces one proof that total inflow over the window exceeds `threshold` without revealing individual amounts, senders, or frequencies.

### API endpoints (`apps/api/src/index.ts`)

- `GET /health`
- `GET /registry/next-id` — reads `CommitmentRegistry.nextId()` via viem
- `GET /offramp/quote` — sample quote from `OfframpRouter`

### Offramp pattern (`packages/offramp/`)

`OfframpRouter` delegates to provider adapters. `StubOfframpProvider` is the placeholder; replace with Paycrest adapter in Phase 2. New providers implement the adapter interface and register with the router — adding a route is a config change, not a refactor.

### Indexer (`packages/indexer/`)

`createIndexer()` watches `CommitmentRegistered` events on Base Sepolia. The off-chain Merkle tree is built from these events and must expose a `/path/:id` endpoint that returns `(root, siblings[20])` — the receipt proof circuit depends on this.

## Key conventions

- **Default chain**: Base mainnet; Base Sepolia for dev/testing.
- **Environment**: Copy `.env.example` → `.env` in each app. Key vars: `RPC_URL`, `COMMITMENT_REGISTRY_ADDRESS`, `PORT`, `DATABASE_URL`.
- **Commitment hash field order**: `(sender_id, recipient_id, amount, timestamp, salt)` — this order is shared between circuits, `zk-sdk`, and off-chain tooling. Changing it breaks all existing proofs.
- **Phase gate**: do not start phase N+1 until phase N has a demoable artifact. See `docs/roadmap-cngn-rails.md`.
- **Verifier lifecycle**: `DevelopmentVerifier` for Phase 0–1 testing; call `PaymentEscrow.setReceiptVerifier(addr)` once Barretenberg generates the production verifier from the final circuit. Add `Ownable2Step` to `setReceiptVerifier` before mainnet.
- **Nullifiers**: computed off-chain as `Poseidon(preimage || "nullifier")`; stored in `PaymentEscrow.nullifierUsed`. A spent nullifier is permanent — no recovery path.
- **Agent keys** (Phase 5+): bounded spend limits and allowlists enforced at the caveat layer; never log mnemonics or raw KYC payloads.
- All onchain changes must include Foundry tests; all circuit changes must pass `nargo test`.
- Provider API calls require timeouts, idempotency, and explicit failure handling — provider APIs are treated as unreliable.

## Privacy model quick reference

| Proof type | Prover reveals | Prover hides |
|---|---|---|
| Receipt (exact) | Amount, timestamp, onchain anchor | Sender, counterparty graph |
| Receipt (range) | Amount bounds, time window, onchain anchor | Exact amount, sender, counterparty |
| Credit attestation | Aggregate > threshold, time window | Individual amounts, senders, frequencies |
