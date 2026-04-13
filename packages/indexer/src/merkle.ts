/**
 * merkle.ts — Incremental Poseidon BN254 Merkle tree.
 *
 * Matches the circuit's poseidon_merkle_root function exactly:
 *   - Leaf: poseidon::bn254::hash_5([sender, recipient, amount, timestamp, salt])
 *   - Internal nodes: poseidon::bn254::hash_2([left, right])
 *   - Depth: 20 (supports up to 2^20 ≈ 1M leaves)
 *
 * Depends on circomlibjs (buildPoseidon). Install once:
 *   pnpm add circomlibjs
 *
 * Usage:
 *   const tree = await PoseidonMerkleTree.create();
 *   const idx  = tree.insert(commitmentLeaf);
 *   const path = tree.proof(idx);  // { root, siblings: Hex[20], index: bigint }
 *   tree.root();                   // bytes32 hex string of current root
 */

import { buildPoseidon } from "circomlibjs";
import type { Hex } from "viem";

export type MerklePath = {
  root:     Hex;
  siblings: Hex[];   // length = TREE_DEPTH
  index:    bigint;
};

const TREE_DEPTH = 20;

export class PoseidonMerkleTree {
  private poseidon!: Awaited<ReturnType<typeof buildPoseidon>>;
  private F!:        ReturnType<typeof buildPoseidon> extends Promise<infer T> ? T["F"] : never;
  private zeros:     bigint[] = [];   // zeros[i] = hash of the empty subtree at level i
  private layers:    bigint[][] = []; // layers[0] = leaves, layers[DEPTH] = [root]
  private nextIndex: bigint = 0n;

  private constructor() {}

  static async create(): Promise<PoseidonMerkleTree> {
    const t = new PoseidonMerkleTree();
    t.poseidon = await buildPoseidon();
    t.F        = t.poseidon.F;
    t._initZeros();
    // Initialize every layer as empty.
    for (let i = 0; i <= TREE_DEPTH; i++) t.layers.push([]);
    return t;
  }

  private _hash2(left: bigint, right: bigint): bigint {
    const raw = this.poseidon([left, right]);
    return this.F.toObject(raw) as bigint;
  }

  private _initZeros(): void {
    // zeros[0] = hash of the empty leaf (0).
    // zeros[i] = hash_2(zeros[i-1], zeros[i-1]) for i > 0.
    this.zeros = [0n];
    for (let i = 1; i <= TREE_DEPTH; i++) {
      this.zeros.push(this._hash2(this.zeros[i - 1], this.zeros[i - 1]));
    }
  }

  /** Insert a commitment leaf (as bigint). Returns the leaf index. */
  insert(leaf: bigint): bigint {
    const idx   = this.nextIndex++;
    let current = leaf;
    let index   = idx;

    for (let level = 0; level < TREE_DEPTH; level++) {
      const layerIdx = Number(index);
      this.layers[level][layerIdx] = current;

      const isRight = index & 1n;
      const sibling = isRight
        ? (this.layers[level][layerIdx - 1] ?? this.zeros[level])
        : (this.layers[level][layerIdx + 1] ?? this.zeros[level]);

      current = isRight
        ? this._hash2(sibling, current)
        : this._hash2(current, sibling);

      index >>= 1n;
    }
    this.layers[TREE_DEPTH][0] = current;
    return idx;
  }

  /** Current Merkle root as a 0x-prefixed hex string. */
  root(): Hex {
    const r = this.layers[TREE_DEPTH][0] ?? this.zeros[TREE_DEPTH];
    return ("0x" + r.toString(16).padStart(64, "0")) as Hex;
  }

  /** Generate a Merkle path for the leaf at `leafIndex`. */
  proof(leafIndex: bigint): MerklePath {
    const siblings: Hex[] = [];
    let index = leafIndex;

    for (let level = 0; level < TREE_DEPTH; level++) {
      const isRight   = index & 1n;
      const siblingIdx = isRight ? Number(index) - 1 : Number(index) + 1;
      const sibling   = this.layers[level][siblingIdx] ?? this.zeros[level];
      siblings.push(("0x" + sibling.toString(16).padStart(64, "0")) as Hex);
      index >>= 1n;
    }

    return { root: this.root(), siblings, index: leafIndex };
  }

  /** Hash 5 field elements (commitment preimage) — matches poseidon::bn254::hash_5. */
  hash5(inputs: bigint[]): bigint {
    if (inputs.length !== 5) throw new Error("hash5 requires exactly 5 inputs");
    const raw = this.poseidon(inputs);
    return this.F.toObject(raw) as bigint;
  }
}
