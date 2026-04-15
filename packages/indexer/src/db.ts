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

CREATE TABLE IF NOT EXISTS payments (
  id                 SERIAL PRIMARY KEY,
  correlation_id     UUID UNIQUE NOT NULL,
  payer_wallet       CHAR(42) NOT NULL,
  recipient_bank     JSONB NOT NULL,
  amount_minor       NUMERIC NOT NULL,
  memo               TEXT,
  state              VARCHAR(20) NOT NULL DEFAULT 'QUOTED',
  commitment         CHAR(66),
  leaf_index         BIGINT,
  offramp_id         VARCHAR(128),
  offramp_provider   VARCHAR(32),
  receive_address    CHAR(42),
  failure_reason     TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_commitment ON payments(commitment);
CREATE INDEX IF NOT EXISTS idx_payments_state ON payments(state);

CREATE TABLE IF NOT EXISTS payment_transitions (
  id               SERIAL PRIMARY KEY,
  correlation_id UUID NOT NULL,
  from_state       VARCHAR(20) NOT NULL,
  to_state         VARCHAR(20) NOT NULL,
  reason           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_payment_transitions_payment
    FOREIGN KEY (correlation_id) REFERENCES payments(correlation_id)
);

CREATE TABLE IF NOT EXISTS dead_letter_payments (
  id               SERIAL PRIMARY KEY,
  correlation_id   UUID NOT NULL,
  previous_state   VARCHAR(20) NOT NULL,
  reason           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export class IndexerDb {
  private pool: pg.Pool;

  constructor(config: DbConfig) {
    this.pool = new Pool({ connectionString: config.connectionString });
  }

  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA);
    await this.pool.query(
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS offramp_callback_sent BOOLEAN NOT NULL DEFAULT false`
    );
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

  async findPaymentByCommitment(
    commitment: string
  ): Promise<{ correlation_id: string; state: string; offramp_callback_sent: boolean } | null> {
    const c = commitment.toLowerCase();
    const res = await this.pool.query(
      `SELECT correlation_id, state, COALESCE(offramp_callback_sent, false) AS offramp_callback_sent
       FROM payments WHERE lower(commitment) = $1`,
      [c]
    );
    const r = res.rows[0];
    return r
      ? {
          correlation_id: String(r.correlation_id),
          state: String(r.state),
          offramp_callback_sent: Boolean(r.offramp_callback_sent)
        }
      : null;
  }

  async setOfframpCallbackSent(correlationId: string): Promise<void> {
    await this.pool.query(
      `UPDATE payments SET offramp_callback_sent = true, updated_at = now() WHERE correlation_id = $1::uuid`,
      [correlationId]
    );
  }

  async transitionPaymentState(
    correlationId: string,
    fromState: string,
    toState: string,
    leafIndex: number | null,
    reason: string
  ): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const cur = await client.query(
        `SELECT state FROM payments WHERE correlation_id = $1::uuid FOR UPDATE`,
        [correlationId]
      );
      const row = cur.rows[0];
      if (!row || String(row.state) !== fromState) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query(
        `UPDATE payments
         SET state = $1,
             leaf_index = COALESCE($2::bigint, leaf_index),
             updated_at = now()
         WHERE correlation_id = $3::uuid`,
        [toState, leafIndex != null ? leafIndex.toString() : null, correlationId]
      );
      await client.query(
        `INSERT INTO payment_transitions (correlation_id, from_state, to_state, reason)
         VALUES ($1::uuid, $2, $3, $4)`,
        [correlationId, fromState, toState, reason]
      );
      await client.query("COMMIT");
      return true;
    } catch {
      await client.query("ROLLBACK");
      return false;
    } finally {
      client.release();
    }
  }
}
