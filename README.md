# Invipay

Private settlement and verifiable trust for African SMEs: **cNGN in, Naira out, proofs in the middle.** This monorepo combines Web2 merchant surfaces (API, PWA, WhatsApp), the Invipay onchain commitment layer, Noir circuits, and (later) a bounded agent.

## Stack (locked for v0)

| Layer | Choice |
| --- | --- |
| Monorepo | pnpm workspaces + Turborepo |
| Circuits | Noir 1.x (`nargo`) — commitments use `std::hash::pedersen_hash` (SNARK-native; Poseidon2 in stdlib is internal-only in current Noir; migrate when exposed or via external crate) |
| Contracts | Foundry (Solidity on Base / Base Sepolia) |
| API | Hono + `@hono/node-server` |
| Merchant UI | Vite + React + TypeScript (PWA-ready) |
| Agent / WA | Node + TypeScript |

## Repo layout

- `apps/web` — merchant PWA
- `apps/api` — HTTP API (commitments, webhooks, orchestration)
- `apps/wa-bot` — WhatsApp adapter
- `apps/agent` — reconciliation / attestations (bounded keys; Phase 5+)
- `packages/contracts` — Foundry
- `packages/circuits` — Noir (`invipay_circuits`, `credit_batch`)
- `packages/zk-sdk` — TypeScript helpers for witnesses and (later) proving
- `packages/indexer` — chain → DB sync
- `packages/shared` — shared types and env schema
- `packages/offramp` — offramp router + provider adapters
- `skills/` — Cursor skills (protocol + trust narrative)
- `docs/` — architecture, roadmap, compliance notes

## Prerequisites

- Node 20+ and [pnpm](https://pnpm.io/)
- [Foundry](https://book.getfoundry.sh/) (`forge`, `cast`)
- [Nargo](https://noir-lang.org/docs/getting_started/installation/) (`noirup` / `nargo`)

## Commands

```bash
pnpm install
pnpm build
pnpm test
```

### API (Phase 1–2)

- `GET /health` — liveness.
- `GET /registry/next-id` — reads `CommitmentRegistry.nextId()` when `RPC_URL` and `COMMITMENT_REGISTRY_ADDRESS` are set (Base Sepolia by default in code).
- `GET /offramp/quote` — sample quote via `StubOfframpProvider` (replace with real partner in Phase 2 production).

### Circuits

```bash
export PATH="$HOME/.nargo/bin:$PATH"
cd packages/circuits/invipay_circuits && nargo test
cd ../credit_batch && nargo test
```

### Contracts

```bash
cd packages/contracts && forge build && forge test
```

## Environment

Copy `apps/api/.env.example` to `apps/api/.env` and `packages/shared/.env.example` to `packages/shared/.env` as needed. Never commit secrets.

## License

Proprietary / UNLICENSED until you attach a license.
