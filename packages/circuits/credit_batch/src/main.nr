//! Credit attestation — aggregate inflow proof with Poseidon Merkle inclusion.
//!
//! What this proves to a lender (or any counterparty):
//!   "Over the window [window_start, window_end], my verified inflows from the
//!    CommitmentRegistry whose Merkle root is `commitment_root` exceeded `threshold`."
//!
//! What the lender does NOT learn:
//!   individual amounts, senders, timestamps, or how many real slots are in the batch.
//!
//! Design choices:
//!   - Fixed batch of BATCH_SIZE slots; unused slots are marked `active = false` and must
//!     carry zero amounts (enforced in-circuit) so a prover cannot sneak extra value in.
//!   - Poseidon BN254 for commitment hashing AND Merkle tree nodes — consistent with
//!     receipt proof circuit and off-chain indexer (circomlibjs buildPoseidon).
//!   - Sum is accumulated in u128 to prevent Field-arithmetic overflow for large batches.
//!   - Each active slot carries its own Merkle inclusion proof against the same root,
//!     so the lender knows every payment in the aggregate is genuinely on-chain.
//!
//! IMPORTANT: Do NOT use std::merkle::compute_merkle_root — it uses pedersen_hash
//! for internal nodes, which diverges from our off-chain Poseidon tree.
//!
//! Note on testing: circuit unit tests use trivial depth-20 trees (single leaf, all
//! siblings zero). Multi-leaf shared-tree tests live in the Phase 1 integration suite
//! once the indexer is running and can produce real sibling paths.

use std::hash::poseidon;

global BATCH_SIZE: u32 = 50;
global TREE_DEPTH: u32 = 20;

// ---------------------------------------------------------------------------
// Poseidon Merkle root — must mirror commitrail_circuits/main.nr
// ---------------------------------------------------------------------------

fn poseidon_merkle_root(leaf: Field, index: Field, path: [Field; 20]) -> Field {
    let index_bits = index.to_le_bits(20);
    let mut current = leaf;
    for i in 0..TREE_DEPTH {
        let path_bit = index_bits[i] as bool;
        let (left, right) = if path_bit {
            (path[i], current)
        } else {
            (current, path[i])
        };
        current = poseidon::bn254::hash_2([left, right]);
    }
    current
}

// ---------------------------------------------------------------------------
// Main circuit
// ---------------------------------------------------------------------------

fn main(
    // --- private witness (one row per batch slot) ---
    sender_ids:    [Field; 50],
    recipient_ids: [Field; 50],
    amounts:       [Field; 50],
    timestamps:    [Field; 50],
    salts:         [Field; 50],
    active:        [bool; 50],    // false = padding slot; must carry amount == 0
    merkle_indices:[Field; 50],
    merkle_paths:  [[Field; 20]; 50],

    // --- public inputs (what the lender receives) ---
    commitment_root: pub Field,   // Merkle root of CommitmentRegistry at proof time
    threshold:       pub u64,     // minimum aggregate inflow the merchant is asserting
    window_start:    pub u64,     // Unix seconds
    window_end:      pub u64,
) {
    let mut total: u128 = 0;

    for i in 0..BATCH_SIZE {
        let commitment = poseidon::bn254::hash_5([
            sender_ids[i],
            recipient_ids[i],
            amounts[i],
            timestamps[i],
            salts[i],
        ]);

        if active[i] {
            // Verify this payment is actually registered on-chain.
            let root = poseidon_merkle_root(commitment, merkle_indices[i], merkle_paths[i]);
            assert(root == commitment_root);

            // Verify payment falls inside the attestation window.
            let ts: u64 = timestamps[i] as u64;
            assert(ts >= window_start);
            assert(ts <= window_end);

            // Accumulate in u128 — prevents overflow for batches up to ~3.4e38 units total.
            total += amounts[i] as u128;
        } else {
            // Padding slots must carry zero amount so no value is silently added.
            assert(amounts[i] == 0);
        }
    }

    // Final assertion: aggregate meets the lender's threshold.
    assert(total >= threshold as u128);
}

// ---------------------------------------------------------------------------
// Helpers (test-only)
// ---------------------------------------------------------------------------

fn make_commitment(s: Field, r: Field, a: Field, ts: Field, salt: Field) -> Field {
    poseidon::bn254::hash_5([s, r, a, ts, salt])
}

fn trivial_poseidon_root(leaf: Field) -> Field {
    poseidon_merkle_root(leaf, 0, [0; 20])
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[test]
fn test_single_active_slot_meets_threshold() {
    // One real payment of ₦2,000,000 against a threshold of ₦1,000,000.
    let sender    = 0xAAAA;
    let recipient = 0xBBBB;
    let amount    = 2_000_000_u64;
    let timestamp = 1_746_050_000_u64;
    let salt      = 0x12345678;

    let commitment = make_commitment(
        sender as Field, recipient as Field, amount as Field, timestamp as Field, salt as Field,
    );
    let root = trivial_poseidon_root(commitment);

    let mut sender_ids:     [Field; 50] = [0; 50];
    let mut recipient_ids:  [Field; 50] = [0; 50];
    let mut amounts_arr:    [Field; 50] = [0; 50];
    let mut timestamps_arr: [Field; 50] = [0; 50];
    let mut salts_arr:      [Field; 50] = [0; 50];
    let mut active_arr:     [bool;  50] = [false; 50];
    let mut m_indices:      [Field; 50] = [0; 50];
    let mut m_paths:        [[Field; 20]; 50] = [[0; 20]; 50];

    sender_ids[0]     = sender as Field;
    recipient_ids[0]  = recipient as Field;
    amounts_arr[0]    = amount as Field;
    timestamps_arr[0] = timestamp as Field;
    salts_arr[0]      = salt as Field;
    active_arr[0]     = true;

    main(
        sender_ids, recipient_ids, amounts_arr, timestamps_arr, salts_arr,
        active_arr, m_indices, m_paths,
        root,
        1_000_000,
        1_746_000_000, 1_747_000_000,
    );
}

#[test]
fn test_exact_threshold_boundary() {
    // Exactly at threshold: ₦5,000,000 == threshold ₦5,000,000. Must pass.
    let sender    = 0xCCCC;
    let recipient = 0xDDDD;
    let amount    = 5_000_000_u64;
    let timestamp = 1_746_100_000_u64;
    let salt      = 0xFEEDFACE;

    let commitment = make_commitment(
        sender as Field, recipient as Field, amount as Field, timestamp as Field, salt as Field,
    );
    let root = trivial_poseidon_root(commitment);

    let mut sender_ids:     [Field; 50] = [0; 50];
    let mut recipient_ids:  [Field; 50] = [0; 50];
    let mut amounts_arr:    [Field; 50] = [0; 50];
    let mut timestamps_arr: [Field; 50] = [0; 50];
    let mut salts_arr:      [Field; 50] = [0; 50];
    let mut active_arr:     [bool;  50] = [false; 50];
    let mut m_indices:      [Field; 50] = [0; 50];
    let mut m_paths:        [[Field; 20]; 50] = [[0; 20]; 50];

    sender_ids[0]     = sender as Field;
    recipient_ids[0]  = recipient as Field;
    amounts_arr[0]    = amount as Field;
    timestamps_arr[0] = timestamp as Field;
    salts_arr[0]      = salt as Field;
    active_arr[0]     = true;

    main(
        sender_ids, recipient_ids, amounts_arr, timestamps_arr, salts_arr,
        active_arr, m_indices, m_paths,
        root,
        5_000_000,
        1_746_000_000, 1_747_000_000,
    );
}

#[test]
fn test_padding_slots_add_no_value() {
    // 49 padding slots with zero amounts; 1 active slot with ₦1,500,000.
    // Slot 7 is active (not slot 0) to prove loop position independence.
    let sender    = 0xEEEE;
    let recipient = 0xFFFF;
    let amount    = 1_500_000_u64;
    let timestamp = 1_746_200_000_u64;
    let salt      = 0xABCDABCD;

    let commitment = make_commitment(
        sender as Field, recipient as Field, amount as Field, timestamp as Field, salt as Field,
    );
    let root = trivial_poseidon_root(commitment);

    let mut sender_ids:     [Field; 50] = [0; 50];
    let mut recipient_ids:  [Field; 50] = [0; 50];
    let mut amounts_arr:    [Field; 50] = [0; 50];
    let mut timestamps_arr: [Field; 50] = [0; 50];
    let mut salts_arr:      [Field; 50] = [0; 50];
    let mut active_arr:     [bool;  50] = [false; 50];
    let mut m_indices:      [Field; 50] = [0; 50];
    let mut m_paths:        [[Field; 20]; 50] = [[0; 20]; 50];

    sender_ids[7]     = sender as Field;
    recipient_ids[7]  = recipient as Field;
    amounts_arr[7]    = amount as Field;
    timestamps_arr[7] = timestamp as Field;
    salts_arr[7]      = salt as Field;
    active_arr[7]     = true;

    main(
        sender_ids, recipient_ids, amounts_arr, timestamps_arr, salts_arr,
        active_arr, m_indices, m_paths,
        root,
        1_000_000,
        1_746_000_000, 1_747_000_000,
    );
}
