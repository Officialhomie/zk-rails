# Architecture

## Layers

1. **Web2 surfaces:** `apps/api`, `apps/web`, `apps/wa-bot` — merchants interact here.
2. **Onchain:** `packages/contracts` — commitment log, later escrow and verifiers.
3. **ZK:** `packages/circuits` — Noir; `packages/zk-sdk` — witness helpers and prover integration.
4. **Data plane:** `packages/indexer` — chain events to database (Postgres in production).
5. **Fiat:** `packages/offramp` — router over Naira payout partners.
6. **Automation:** `apps/agent` — bounded reconciliation and attestations after real traffic exists.

## Trust model

- **Public:** commitment hashes and chain events.
- **Private:** preimages and payment graphs stay off public explorers; disclosed via proofs to chosen counterparties.

See the roadmap in [roadmap.md](./roadmap.md) for phased delivery.
