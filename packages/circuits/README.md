# Commitrail circuits (Noir)

Two packages:

- `commitrail_circuits` — receipt proof (Pedersen commitment preimage).
- `credit_batch` — aggregate inflow attestation over 50 payment slots.

Noir 1.x uses `std::hash::pedersen_hash` for SNARK-friendly commitments. If you require Poseidon for cross-stack compatibility, add a audited Poseidon library or wait for a public `Poseidon2::hash` export in Noir’s stdlib, then regenerate artifacts.

## Commands

```bash
export PATH="$HOME/.nargo/bin:$PATH"
pnpm --filter @commitrail/circuits test
```

### Production verifier

Generate a Solidity verifier with your Barretenberg / proving pipeline (`bb` CLI or Noir tooling compatible with your nargo version). Replace `DevelopmentVerifier` in `packages/contracts` before mainnet.
