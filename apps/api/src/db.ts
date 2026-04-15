import { createHash } from "node:crypto";
import pg from "pg";
import type { BankDetails, PaymentRow, PaymentState, PaymentTransitionRow } from "@invipay/shared";

const { Pool } = pg;

const PAYMENTS_SCHEMA = `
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

CREATE TABLE IF NOT EXISTS processed_webhooks (
  webhook_id     TEXT PRIMARY KEY,
  processed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS deferred_webhooks (
  id              SERIAL PRIMARY KEY,
  correlation_id  UUID NOT NULL REFERENCES payments(correlation_id),
  payload         TEXT NOT NULL,
  applied         BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_deferred_corr ON deferred_webhooks(correlation_id) WHERE applied = false;
`;

function rowToPayment(r: Record<string, unknown>): PaymentRow {
  return {
    id: Number(r.id),
    correlation_id: String(r.correlation_id),
    payer_wallet: String(r.payer_wallet),
    recipient_bank: r.recipient_bank as BankDetails,
    amount_minor: String(r.amount_minor),
    memo: r.memo != null ? String(r.memo) : null,
    state: r.state as PaymentState,
    commitment: String(r.commitment ?? ""),
    leaf_index: r.leaf_index != null ? String(r.leaf_index) : null,
    offramp_id: r.offramp_id != null ? String(r.offramp_id) : null,
    offramp_provider: r.offramp_provider != null ? String(r.offramp_provider) : null,
    receive_address: r.receive_address != null ? String(r.receive_address) : null,
    failure_reason: r.failure_reason != null ? String(r.failure_reason) : null,
    idempotency_hash: r.idempotency_hash != null ? String(r.idempotency_hash) : null,
    offramp_callback_sent: Boolean(r.offramp_callback_sent),
    created_at: r.created_at as Date,
    updated_at: r.updated_at as Date
  };
}

/** Deterministic idempotency material (header wins when present). */
export function computeIdempotencyHash(input: {
  idempotencyKeyHeader?: string;
  payerWallet: string;
  amountMinor: string;
  bankCode: string;
  accountNumber: string;
}): string {
  const base =
    input.idempotencyKeyHeader?.trim() ||
    `${input.payerWallet.toLowerCase()}:${input.amountMinor}:${input.bankCode}:${input.accountNumber}`;
  return createHash("sha256").update(base, "utf8").digest("hex");
}

export function idempotencyAdvisoryKeys(hex64: string): [number, number] {
  const buf = Buffer.from(hex64.slice(0, 16), "hex");
  return [buf.readInt32BE(0), buf.readInt32BE(4)];
}

export class PaymentDb {
  readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  async migrate(): Promise<void> {
    await this.pool.query(PAYMENTS_SCHEMA);
    await this.applyHardeningPatches();
  }

  /** Idempotent ALTERs for existing databases. */
  private async applyHardeningPatches(): Promise<void> {
    const patches = [
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS idempotency_hash CHAR(64)`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS offramp_callback_sent BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS client_response_json JSONB`,
      `CREATE INDEX IF NOT EXISTS idx_payments_idempotency ON payments(idempotency_hash)`,
      `ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_positive`,
      `ALTER TABLE payments ADD CONSTRAINT payments_amount_positive CHECK (amount_minor > 0)`
    ];
    for (const sql of patches) {
      try {
        await this.pool.query(sql);
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes("already exists")) throw e;
      }
    }
    try {
      await this.pool.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_commitment_unique ON payments (commitment)`
      );
    } catch {
      /* duplicate commitments in legacy DB — operator must clean before unique applies */
    }
    await this.pool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_leaf_unique
      ON payments (leaf_index) WHERE leaf_index IS NOT NULL
    `);
    try {
      await this.pool.query(`ALTER TABLE payments ALTER COLUMN commitment SET NOT NULL`);
    } catch {
      /* legacy NULL commitments */
    }
  }

  /** Serialize initiate flows for the same idempotency key. */
  async withIdempotencyLock<T>(idempotencyHash: string, fn: () => Promise<T>): Promise<T> {
    const [k1, k2] = idempotencyAdvisoryKeys(idempotencyHash);
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1, $2)", [k1, k2]);
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [k1, k2]);
      client.release();
    }
  }

  async findIdempotentRecent(
    idempotencyHash: string,
    windowMinutes: number
  ): Promise<{ row: PaymentRow; clientResponse: unknown } | null> {
    const res = await this.pool.query(
      `SELECT * FROM payments
       WHERE idempotency_hash = $1
         AND state IN ('QUOTED','ONCHAIN_PENDING')
         AND created_at > now() - ($2::int * interval '1 minute')
       ORDER BY created_at DESC
       LIMIT 1`,
      [idempotencyHash, windowMinutes]
    );
    const r = res.rows[0];
    if (!r) return null;
    const row = rowToPayment(r);
    const clientResponse = r.client_response_json ?? null;
    return { row, clientResponse };
  }

  async insertPayment(input: {
    correlationId: string;
    payerWallet: string;
    recipientBank: BankDetails;
    amountMinor: bigint;
    memo: string | null;
    commitment: string;
    state: PaymentState;
    idempotencyHash: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO payments
        (correlation_id, payer_wallet, recipient_bank, amount_minor, memo, state, commitment, idempotency_hash)
       VALUES ($1::uuid, $2, $3::jsonb, $4, $5, $6, $7, $8)`,
      [
        input.correlationId,
        input.payerWallet.toLowerCase(),
        JSON.stringify(input.recipientBank),
        input.amountMinor.toString(),
        input.memo,
        input.state,
        input.commitment.toLowerCase(),
        input.idempotencyHash
      ]
    );
  }

  async saveClientResponseJson(correlationId: string, json: unknown): Promise<void> {
    await this.pool.query(`UPDATE payments SET client_response_json = $2::jsonb WHERE correlation_id = $1::uuid`, [
      correlationId,
      JSON.stringify(json)
    ]);
  }

  async getPayment(correlationId: string): Promise<PaymentRow | null> {
    const res = await this.pool.query(`SELECT * FROM payments WHERE correlation_id = $1::uuid`, [
      correlationId
    ]);
    const r = res.rows[0];
    return r ? rowToPayment(r) : null;
  }

  async getPaymentByCommitment(commitment: string): Promise<PaymentRow | null> {
    const c = commitment.toLowerCase();
    const res = await this.pool.query(`SELECT * FROM payments WHERE lower(commitment) = $1`, [c]);
    const r = res.rows[0];
    return r ? rowToPayment(r) : null;
  }

  async getPaymentByOfframpId(offrampId: string): Promise<PaymentRow | null> {
    const res = await this.pool.query(`SELECT * FROM payments WHERE offramp_id = $1`, [offrampId]);
    const r = res.rows[0];
    return r ? rowToPayment(r) : null;
  }

  async tryInsertProcessedWebhook(webhookId: string): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO processed_webhooks (webhook_id) VALUES ($1) ON CONFLICT (webhook_id) DO NOTHING RETURNING webhook_id`,
      [webhookId]
    );
    return res.rowCount === 1;
  }

  async deleteProcessedWebhook(webhookId: string): Promise<void> {
    await this.pool.query(`DELETE FROM processed_webhooks WHERE webhook_id = $1`, [webhookId]);
  }

  async insertDeferredWebhook(correlationId: string, payload: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO deferred_webhooks (correlation_id, payload) VALUES ($1::uuid, $2)`,
      [correlationId, payload]
    );
  }

  async listDeferredWebhooks(correlationId: string): Promise<{ id: number; payload: string }[]> {
    const res = await this.pool.query(
      `SELECT id, payload FROM deferred_webhooks WHERE correlation_id = $1::uuid AND applied = false ORDER BY id`,
      [correlationId]
    );
    return res.rows.map((r) => ({ id: Number(r.id), payload: String(r.payload) }));
  }

  async markDeferredWebhookApplied(id: number): Promise<void> {
    await this.pool.query(`UPDATE deferred_webhooks SET applied = true WHERE id = $1`, [id]);
  }

  async setOfframpCallbackSent(correlationId: string, sent: boolean): Promise<void> {
    await this.pool.query(
      `UPDATE payments SET offramp_callback_sent = $2, updated_at = now() WHERE correlation_id = $1::uuid`,
      [correlationId, sent]
    );
  }

  async claimOfframpInit(correlationId: string): Promise<PaymentRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const cur = await client.query(
        `SELECT * FROM payments WHERE correlation_id = $1::uuid FOR UPDATE`,
        [correlationId]
      );
      const row = cur.rows[0];
      if (!row || String(row.state) !== "ONCHAIN_CONFIRMED") {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query(
        `UPDATE payments SET state = 'OFFRAMP_PENDING', offramp_id = '__PENDING__', updated_at = now()
         WHERE correlation_id = $1::uuid`,
        [correlationId]
      );
      await client.query(
        `INSERT INTO payment_transitions (correlation_id, from_state, to_state, reason)
         VALUES ($1::uuid, 'ONCHAIN_CONFIRMED', 'OFFRAMP_PENDING', $2)`,
        [correlationId, "Offramp initiation claimed"]
      );
      await client.query("COMMIT");
      const p = await this.getPayment(correlationId);
      return p;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async finalizeOfframpInit(
    correlationId: string,
    initiationId: string,
    provider: string,
    receiveAddress: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE payments SET offramp_id = $2, offramp_provider = $3, receive_address = $4, updated_at = now()
       WHERE correlation_id = $1::uuid`,
      [correlationId, initiationId, provider, receiveAddress.toLowerCase()]
    );
  }

  async rollbackOfframpClaim(correlationId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const cur = await client.query(
        `SELECT state, offramp_id FROM payments WHERE correlation_id = $1::uuid FOR UPDATE`,
        [correlationId]
      );
      const row = cur.rows[0];
      if (!row || String(row.state) !== "OFFRAMP_PENDING" || String(row.offramp_id) !== "__PENDING__") {
        await client.query("ROLLBACK");
        return;
      }
      await client.query(
        `UPDATE payments SET state = 'ONCHAIN_CONFIRMED', offramp_id = NULL, offramp_provider = NULL, receive_address = NULL, updated_at = now()
         WHERE correlation_id = $1::uuid`,
        [correlationId]
      );
      await client.query(
        `INSERT INTO payment_transitions (correlation_id, from_state, to_state, reason)
         VALUES ($1::uuid, 'OFFRAMP_PENDING', 'ONCHAIN_CONFIRMED', $2)`,
        [correlationId, "Offramp initiate failed — rolled back for retry"]
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async updatePaymentFields(
    correlationId: string,
    fields: Partial<{
      state: PaymentState;
      leaf_index: bigint | null;
      offramp_id: string | null;
      offramp_provider: string | null;
      receive_address: string | null;
      failure_reason: string | null;
    }>
  ): Promise<void> {
    const sets: string[] = ["updated_at = now()"];
    const vals: unknown[] = [];
    let i = 1;
    if (fields.state != null) {
      sets.push(`state = $${i++}`);
      vals.push(fields.state);
    }
    if (fields.leaf_index !== undefined) {
      sets.push(`leaf_index = $${i++}`);
      vals.push(fields.leaf_index?.toString() ?? null);
    }
    if (fields.offramp_id !== undefined) {
      sets.push(`offramp_id = $${i++}`);
      vals.push(fields.offramp_id);
    }
    if (fields.offramp_provider !== undefined) {
      sets.push(`offramp_provider = $${i++}`);
      vals.push(fields.offramp_provider);
    }
    if (fields.receive_address !== undefined) {
      sets.push(`receive_address = $${i++}`);
      vals.push(fields.receive_address?.toLowerCase() ?? null);
    }
    if (fields.failure_reason !== undefined) {
      sets.push(`failure_reason = $${i++}`);
      vals.push(fields.failure_reason);
    }
    vals.push(correlationId);
    await this.pool.query(
      `UPDATE payments SET ${sets.join(", ")} WHERE correlation_id = $${i}::uuid`,
      vals
    );
  }

  async insertTransition(
    correlationId: string,
    fromState: PaymentState,
    toState: PaymentState,
    reason?: string
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO payment_transitions (correlation_id, from_state, to_state, reason)
       VALUES ($1::uuid, $2, $3, $4)`,
      [correlationId, fromState, toState, reason ?? null]
    );
  }

  async getTransitions(correlationId: string): Promise<PaymentTransitionRow[]> {
    const res = await this.pool.query(
      `SELECT * FROM payment_transitions WHERE correlation_id = $1::uuid ORDER BY id`,
      [correlationId]
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      correlation_id: String(r.correlation_id),
      from_state: r.from_state as PaymentState,
      to_state: r.to_state as PaymentState,
      reason: r.reason != null ? String(r.reason) : null,
      created_at: r.created_at as Date
    }));
  }

  async listStuck(minutes: number): Promise<PaymentRow[]> {
    const res = await this.pool.query(
      `SELECT * FROM payments
       WHERE state IN ('ONCHAIN_PENDING','OFFRAMP_PENDING')
         AND updated_at < now() - ($1::int * interval '1 minute')`,
      [minutes]
    );
    return res.rows.map(rowToPayment);
  }

  async listFailedForRefund(minutes: number): Promise<PaymentRow[]> {
    const res = await this.pool.query(
      `SELECT * FROM payments
       WHERE state = 'OFFRAMP_FAILED'
         AND updated_at < now() - ($1::int * interval '1 minute')
         AND leaf_index IS NOT NULL`,
      [minutes]
    );
    return res.rows.map(rowToPayment);
  }

  async insertDeadLetter(correlationId: string, previousState: PaymentState, reason: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO dead_letter_payments (correlation_id, previous_state, reason)
       VALUES ($1::uuid, $2, $3)`,
      [correlationId, previousState, reason]
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
