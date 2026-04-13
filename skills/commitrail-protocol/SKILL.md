---
name: commitrail-protocol
description: Solidity, Base, and key-handling conventions for Commitrail — safety rails for contracts, agents, and integrations.
---

# Protocol and safety conventions

## Chains

- Default target: **Base** (and **Base Sepolia** for development). Keep ABIs and addresses in `packages/shared` once deployed.

## Keys

- **User keys:** never log mnemonics or private keys. Never send them to the agent.
- **Agent keys:** use dedicated keys with **strict spend limits** and allowlists. Rotate on incident.

## Contracts

- `CommitmentRegistry` is append-only; changing history is a migration, not an edit.
- Replace `DevelopmentVerifier` with a generated verifier before production.

## cNGN / offramps

- Treat provider APIs as **unstable externalities**: timeouts, idempotency keys, and explicit failure surfaces are mandatory.
