# cNGN Rails — Product Roadmap

**One-sentence product:** cNGN Rails is the private settlement layer for African SMEs — businesses collect in cNGN, cash out invisibly to bank or mobile money, and every payment silently mints a private, verifiable trust record they can later spend as a receipt to a supplier, an attestation to a lender, or a compliance proof to a regulator, without ever exposing their full financial life.

**Gate rule:** No phase starts until the previous phase has a demoable artifact you can show a stranger. If a phase slips, shrink its scope — do not skip the gate.

---

## Phase 0 — Proof of Math (Week 1)

**Goal:** The circuits work, on Base Sepolia, for under the gas budget the production system needs. Nothing else.

**Deliverables:**
- `commitrail_circuits`: upgraded to Poseidon2, range-bounded selective disclosure, Merkle inclusion — `nargo test` passes
- `credit_batch`: upgraded to Poseidon2, u128 sum, active-slot mask, Merkle inclusion — `nargo test` passes
- `ReceiptVerifier.sol` and `CreditAttestationVerifier.sol` deployed to Base Sepolia (using `DevelopmentVerifier` stub for now)
- One transaction hash on Base Sepolia where `CommitmentRegistry.registerCommitment` was called and a proof verified against it from CLI

**Gate:** `nargo prove` + `nargo verify` succeed locally; verifier contracts are live at known addresses; cost per `verify()` call < 300k gas.

---

## Phase 1 — Commitment Spine (Weeks 2–3)

**Goal:** The data model is solid. Money does not move yet.

**Deliverables:**
- `PaymentEscrow.sol`: accepts cNGN, registers commitment, settles on ZK proof, maintains nullifier set
- Indexer upgraded to maintain an off-chain Merkle tree of all registered commitments, exposing current root + Merkle path per commitment ID via a REST endpoint
- Encrypted preimage storage: `apps/api` stores `{ id, ciphertext }` keyed by recipient pubkey; plaintext never touches the database
- CLI tool: given a preimage + Merkle path, generates a receipt proof and calls `settleEscrow`

**Gate:** You can `POST /escrow` (creates on-chain commitment + locks cNGN), then run the CLI to generate a proof and settle it, in one terminal session.

---

## Phase 2 — cNGN and Offramp Integration (Weeks 4–5)

**Goal:** Real Naira lands in a real bank account, end to end.

**Deliverables:**
- cNGN ERC-20 integrated on Base Sepolia (testnet token or consortium staging address)
- `OfframpRouter` first real route: Paycrest adapter (replace `StubOfframpProvider`)
- `PaymentEscrow.sol` settlement triggers the offramp router automatically on proof verification
- Basic rate oracle: pulls cNGN/NGN rate at settlement time, records it in the commitment for audit trail

**Gate:** A real ₦1,000 (or testnet equivalent) flows from sender wallet → `PaymentEscrow` → cNGN → Paycrest → GTB/Kuda account, with a receipt link the recipient can share that resolves to a verifiable proof.

---

## Phase 3 — Merchant Surface (Weeks 6–7)

**Goal:** One real SME uses this for a week of real business.

**Deliverables:**
- WhatsApp bot (3 commands only: create payment link, check status, get receipt QR)
- PWA back-office: payment history list + "generate 90-day attestation" button
- Receipt page: shareable URL that contains a ZK proof verifiable in-browser via WASM

**Gate:** Find one Lagos SME — a friend, not a stranger — and watch them run real transactions for seven days without your help. Count the error states they hit. That list is your Phase 4 backlog.

---

## Phase 4 — Hardening and Second Offramp (Weeks 8–9)

**Goal:** The machine is reliable enough to trust with other people's money.

**Deliverables:**
- Second offramp route in router (Azza or Onboard) for fallback reliability
- Monitoring: alert on failed settlements, stuck escrows, proof verification failures
- Runbooks: what to do when Paycrest is down, when the Merkle root drifts, when a nullifier collision is attempted
- AML/KYC policy document (reuse 0xVerse base): merchant onboarding thresholds aligned to FATF guidance for Nigeria
- Testnet → mainnet migration checklist

**Gate:** 99% settlement success rate over 100 real transactions across at least two SMEs. An incident log that was actually read and acted on.

---

## Phase 5 — Agent Layer (Weeks 10–11)

**Goal:** The system handles the middle of the workflow so the SME only touches approvals.

**Agent responsibilities:**
- Milestone tracker: nudges client when delivery is awaiting approval; escalates after 48h
- Reconciliation: matches incoming cNGN payments to open invoices and marks them settled
- Monthly credit attestation: generates and signs the 90-day aggregate proof on behalf of the merchant, stores it for lender submission
- Dispute triage: summarises the payment history and deliverable log for human escalation

**Constraints:**
- Agent wallet has MDF caveats: can request proof generation, cannot move funds without merchant co-signature
- All agent actions are logged with timestamps and commitment references for audit

**Gate:** Agent handles ≥ 50% of user-initiated queries without human escalation over two weeks of live traffic. One credit attestation accepted by a pilot lender (even informal) as underwriting input.

---

## Phase 6 — Regulatory Surface (Week 12 and ongoing)

**Goal:** You walk in with receipts, not a pitch deck.

**Deliverables:**
- Quorum viewing key scheme: `(n-of-m)` regulator threshold for unlocking individual transaction preimages, logged onchain
- Compliance paper: formal write-up of the privacy model, AML controls, and cryptographic proof-of-compliance approach — publishable, citable by other African builders
- CBN/SEC meeting: formal engagement with at least one regulator, written response received
- Published proof-of-reserves equivalent for cNGN escrow balances (the gap the cNGN consortium hasn't closed)

**Gate:** One formal regulator meeting on record. One compliance document that a lawyer has read and not immediately discarded.

---

## Architecture at a glance

```
Sender
  └─ createEscrow(cNGN, amount, commitment) ──► PaymentEscrow.sol
                                                  │
                                                  ├─ locks cNGN
                                                  └─ CommitmentRegistry.registerCommitment(hash)
                                                            │
                                                         Indexer
                                                            │ builds Merkle tree
                                                            └─ exposes (root, path[id])

Recipient
  └─ CLI/Agent generates ReceiptProof
       inputs:  preimage (private) + Merkle path (private)
       outputs: proof + (commitment_root, amount_min, amount_max, ts_min, ts_max) (public)
       │
       └─ settleEscrow(proof, publicInputs, nullifier)
              │
              ├─ ReceiptVerifier.verify(proof, inputs) ✓
              ├─ burn nullifier
              └─ OfframpRouter.route(cNGN, recipient) → Paycrest → Naira in bank
```

---

## ZK privacy model (what each proof reveals and hides)

| Use case | Prover | Verifier learns | Verifier does NOT learn |
|---|---|---|---|
| Receipt | Merchant to supplier | amount ∈ [min,max], timestamp ∈ [T1,T2], payment is registered | Exact amount, sender, counterparty graph |
| Credit attestation | Merchant to lender | aggregate inflow > threshold over 90 days | Individual payment amounts, senders, frequencies |
| Compliance | Merchant/platform to regulator | No payment counterparty is on OFAC/EFCC list | Full counterparty list |
| Identity binding (Phase 6) | Merchant across key rotations | Same entity as prior reputation | Current wallet address |

---

## Revenue stack (uncorrelated failure modes)

| Stream | Trigger | Cycle dependency |
|---|---|---|
| Settlement fee (basis points on cNGN volume) | Every payment | Requires active SME base |
| Attestation fee (per credit proof generated) | Loan applications | Requires credit market activity |
| Offramp spread (FX route arbitrage) | Every payout | Requires cNGN liquidity |
| Lender API access (underwriting data product) | Monthly subscription | Requires lender partnerships |
| Regulator compliance SaaS | Annual contract | Requires regulatory engagement |

No two streams fail on the same cycle. A crypto winter that kills sponsor budgets still leaves attestation fees and the compliance product intact.
