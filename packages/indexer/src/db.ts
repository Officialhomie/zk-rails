/**
 * db.ts — Postgres persistence layer for the indexer.
 *
 * Schema (applied via migrate() on startup):
 *   commitments  — one row per PaymentRecorded event; encrypted_preimage is a client-side
 *                  opaque blob produced by the zk-sdk before the event is emitted.
 *   indexer_state — single-row cursor tracking the last indexed block number.
 *
 * Install deps:
 *   pnpm add pg
 *   pnpm add -D @types/pg
 */

import pg from "pg";
const { Pool } = pg;

export type DbConfig = {
  connectionString: string;
};

export type CommitmentRow = {
  leaf_index:         number;
  commitment:         string;   // bytes32 hex
  sender:             string;   // address
  recipient:          string;   // address
  amount:             string;   // bigint as string (avoid precision loss)
  offramp_target:     string;   // address, zero-address if none
  tx_hash:            string;   // bytes32 hex
  block_number:       number;
  encrypted_preimage: string | null;  // hex blob, null until POSTed by sender
  merkle_root:        string | null;  // set after submitRoot call
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commitments (
  leaf_index         BIGINT PRIMARY KEY,
  commitment         CHAR(66)    NOT NULL,
  sender             CHAR(42)    NOT NULL,
  recipient          CHAR(42)    NOT NULL,
  amount             NUMERIC     NOT NULL,
  offramp_target     CHAR(42)    NOT NULL,
  tx_hash            CHAR(66)    NOT NULL,
  block_number       BIGINT      NOT NULL,
  encrypted_preimage TEXT,
  merkle_root        CHAR(66),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS indexer_state (
  id            INT PRIMARY KEY DEFAULT 1,
  last_block    BIGINT NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Ensure the single-row state row exists.
INSERT INTO indexer_state (id, last_block)
  VALUES (1, 0)
  ON CONFLICT (id) DO NOTHING;
`;

export class IndexerDb {
  private pool: pg.Pool;

  constructor(config: DbConfig) {
    this.pool = new Pool({ connectionString: config.connectionString });
  }

  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA);
  }

  async getLastBlock(): Promise<bigint> {
    const res = await this.pool.query(
      "SELECT last_block FROM indexer_state WHERE id = 1"
    );
    return BigInt(res.rows[0]?.last_block ?? 0);
  }

  async setLastBlock(block: bigint): Promise<void> {
    await this.pool.query(
      "UPDATE indexer_state SET last_block = $1, updated_at = now() WHERE id = 1",
      [block.toString()]
    );
  }

  async insertCommitment(row: Omit<CommitmentRow, "encrypted_preimage" | "merkle_root">): Promise<void> {
    await this.pool.query(
      `INSERT INTO commitments
         (leaf_index, commitment, sender, recipient, amount, offramp_target, tx_hash, block_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (leaf_index) DO NOTHING`,
      [
        row.leaf_index,
        row.commitment,
        row.sender,
        row.recipient,
        row.amount,
        row.offramp_target,
        row.tx_hash,
        row.block_number,
      ]
    );
  }

  async upsertEncryptedPreimage(leafIndex: number, blob: string): Promise<void> {
    await this.pool.query(
      "UPDATE commitments SET encrypted_preimage = $1 WHERE leaf_index = $2",
      [blob, leafIndex]
    );
  }

  async updateMerkleRoot(leafIndex: number, root: string): Promise<void> {
    await this.pool.query(
      "UPDATE commitments SET merkle_root = $1 WHERE leaf_index = $2",
      [root, leafIndex]
    );
  }

  async getCommitment(leafIndex: number): Promise<CommitmentRow | null> {
    const res = await this.pool.query(
      "SELECT * FROM commitments WHERE leaf_index = $1",
      [leafIndex]
    );
    return res.rows[0] ?? null;
  }

  async getLeaves(fromIndex = 0): Promise<CommitmentRow[]> {
    const res = await this.pool.query(
      "SELECT * FROM commitments WHERE leaf_index >= $1 ORDER BY leaf_index",
      [fromIndex]
    );
    return res.rows;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
