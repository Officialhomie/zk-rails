# Gas Cost Baseline — CNGNRailsCommitments

Tracked targets (from `make gas-report` / `forge test --gas-report`):

| Function             | Target    | Last measured | Date       |
|----------------------|-----------|---------------|------------|
| `recordPayment`      | < 250 000 | —             | (not run)  |
| `submitRoot`         | < 60 000  | —             | (not run)  |
| `verifyReceipt`      | < 320 000 | —             | (not run)  |
| `consumeAttestation` | < 320 000 | —             | (not run)  |
| `cancelPayment`      | < 60 000  | —             | (not run)  |

## How to update

```bash
make gas-report
```

This overwrites this file with the full Foundry gas report. After running:
1. Record the measured values in the table above.
2. If any function exceeds its target, investigate before merging.
3. Commit the updated file.

## Notes

- `verifyReceipt` and `consumeAttestation` call `IVerifier.verify` which in Phase 0–1 is
  `DevelopmentVerifier` (trivial). The Barretenberg verifier will be significantly more
  expensive — expect 500k–2M gas depending on the final circuit. Measure after Phase 1 gate.
- `recordPayment` should stay under 250k even with the Barretenberg verifier since it does
  no proof verification — only a token transfer, storage writes, and event emission.
