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
pnpm --filter @invipay/api dev
pnpm --filter @invipay/api test

# Smart contracts (packages/contracts)
forge build
forge test -vvv
forge test --match-test testFunctionName -vvv

# ZK circuits (packages/circuits) — run from the circuit directory
cd packages/circuits/invipay_circuits && nargo test
cd packages/circuits/credit_batch && nargo test

# TypeScript type-check a package
cd apps/api && npx tsc --noEmit
```

## Architecture

**Invipay** is a private settlement layer for African SMEs. Businesses collect in cNGN, cash out to Naira via offramp partners, and every payment silently mints a verifiable ZK trust record spendable as a receipt, credit attestation, or compliance proof — without exposing the full payment graph.

Full product roadmap: [docs/roadmap-invipay.md](docs/roadmap-invipay.md).

### Monorepo layout

| Path | Package | Role |
|------|---------|------|
| `apps/api` | `@invipay/api` | Hono HTTP API |
| `apps/web` | `@invipay/web` | React/Vite merchant PWA console |
| `apps/wa-bot` | `@invipay/wa-bot` | WhatsApp adapter (Phase 3) |
| `apps/agent` | `@invipay/agent` | Reconciliation/attestation bot (Phase 5+) |
| `packages/contracts` | `@invipay/contracts` | Foundry + Solidity on Base/Base Sepolia |
| `packages/circuits` | — | Noir ZK circuits (receipt proofs, credit attestation) |
| `packages/shared` | `@invipay/shared` | Zod env schema + shared types |
| `packages/zk-sdk` | `@invipay/zk-sdk` | Witness helpers for Barretenberg prover |
| `packages/offramp` | `@invipay/offramp` | Fiat payout router (cNGN → Naira) |
| `packages/indexer` | `@invipay/indexer` | Chain event indexer (viem + Postgres) |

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
- **InvipayCommitments.sol** — Phase 1+ Invipay commitments contract: `recordPayment`, ring-buffer roots, `verifyReceipt` / `consumeAttestation`. `setReceiptVerifier`, `setCreditVerifier`, and `setRootOracle` are **`Ownable2Step`-only** (deployer is initial owner).
- **IVerifier.sol** — pluggable interface; `verify(proof, publicInputs)`.
- **DevelopmentVerifier.sol** — always returns `true`; Phase 0 only, never production.

### ZK circuits (`packages/circuits/`)

Both circuits use **Poseidon** (`poseidon::bn254::hash_5`) — SNARK-native, ~3× fewer constraints than Pedersen. Commitment field ordering must match off-chain hashing: `(sender_id, recipient_id, amount, timestamp, salt)`.

**`invipay_circuits/main.nr` — receipt proof with selective disclosure**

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

- `GET /health` — Postgres, Base RPC, cNGN `decimals()`, Paycrest/stub health (cached)
- `GET /offramp/health` — per-provider quote/initiation health from `OfframpRouter`
- `GET /registry/next-id` — reads `CommitmentRegistry.nextId()` via viem (legacy)
- `GET /offramp/quote` — sample quote from `OfframpRouter`
- `POST /payments/initiate` — creates `payments` row, Poseidon commitment, `recordPayment` calldata + HMAC
- `GET /payments/:correlationId` — payment row + `payment_transitions` history
- `POST /webhooks/paycrest` — raw body + `X-Paycrest-Signature` → state updates
- `POST /internal/trigger-offramp` — header `x-internal-secret`; starts Paycrest order after indexer confirmation
- `GET /receipts/:commitment` — public receipt metadata (amount, date, status, URLs)
- `GET /receipts/:commitment/pdf` — PDF receipt (server-side `pdfkit` + QR)

### Payment state machine (Postgres)

States: `QUOTED` → `ONCHAIN_PENDING` → `ONCHAIN_CONFIRMED` → `OFFRAMP_PENDING` → `OFFRAMP_SETTLED` | `OFFRAMP_FAILED` | `REFUNDED`. Invalid transitions throw `InvalidTransitionError`. The indexer, sharing `DATABASE_URL`, moves `ONCHAIN_PENDING` → `ONCHAIN_CONFIRMED` when it indexes `PaymentRecorded`, then optionally `POST`s `OFFRAMP_CALLBACK_URL`.

### Offramp pattern (`packages/offramp/`)

`OfframpRouter` delegates to `OfframpProvider` adapters: `quote`, `initiate`, `status`, `webhook`, `health`. **`PaycrestProvider`** (live) and **`StubOfframpProvider`** (dev) are wired from env (`PAYCREST_API_KEY` + `PAYCREST_WEBHOOK_SECRET` selects Paycrest). Router also exposes `dispatchWebhook` for HTTP ingress.

### Indexer (`packages/indexer/`)

`createIndexer()` watches `CommitmentRegistered` events on Base Sepolia. The off-chain Merkle tree is built from these events and must expose a `/path/:id` endpoint that returns `(root, siblings[20])` — the receipt proof circuit depends on this.

## Key conventions

- **Default chain**: Base mainnet; Base Sepolia for dev/testing.
- **Environment**: Copy `.env.example` → `.env` in each app. Key vars: `RPC_URL`, `COMMITMENT_REGISTRY_ADDRESS`, `PORT`, `DATABASE_URL`.
- **Commitment hash field order**: `(sender_id, recipient_id, amount, timestamp, salt)` — this order is shared between circuits, `zk-sdk`, and off-chain tooling. Changing it breaks all existing proofs.
- **Phase gate**: do not start phase N+1 until phase N has a demoable artifact. See `docs/roadmap-invipay.md`.
- **Verifier lifecycle**: `DevelopmentVerifier` for Phase 0–1 testing; wire production Barretenberg verifiers before mainnet. On `InvipayCommitments`, verifier and oracle setter functions are **`Ownable2Step`-gated** (transfer ownership carefully on deploy).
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
