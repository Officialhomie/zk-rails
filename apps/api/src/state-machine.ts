import type { PaymentState } from "@invipay/shared";
import type { PaymentDb } from "./db.js";

export class InvalidTransitionError extends Error {
  constructor(from: PaymentState, to: PaymentState) {
    super(`Invalid payment transition: ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
  }
}

const ALLOWED: Record<PaymentState, PaymentState[]> = {
  QUOTED: ["ONCHAIN_PENDING"],
  ONCHAIN_PENDING: ["ONCHAIN_CONFIRMED"],
  ONCHAIN_CONFIRMED: ["OFFRAMP_PENDING"],
  OFFRAMP_PENDING: ["OFFRAMP_SETTLED", "OFFRAMP_FAILED", "REFUND_PENDING", "REFUNDED", "ONCHAIN_CONFIRMED"],
  OFFRAMP_FAILED: ["REFUND_PENDING"],
  REFUND_PENDING: ["REFUNDED"],
  OFFRAMP_SETTLED: [],
  REFUNDED: []
};

export function canTransition(from: PaymentState, to: PaymentState): boolean {
  return ALLOWED[from]?.includes(to) ?? false;
}

export async function transitionPayment(
  db: PaymentDb,
  correlationId: string,
  newState: PaymentState,
  reason?: string,
  extra?: Partial<{
    leaf_index: bigint | null;
    offramp_id: string | null;
    offramp_provider: string | null;
    receive_address: string | null;
    failure_reason: string | null;
  }>
) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    const cur = await client.query(`SELECT state FROM payments WHERE correlation_id = $1::uuid FOR UPDATE`, [
      correlationId
    ]);
    const row = cur.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      throw new Error("Payment not found");
    }
    const fromState = row.state as PaymentState;
    if (!canTransition(fromState, newState)) {
      await client.query("ROLLBACK");
      throw new InvalidTransitionError(fromState, newState);
    }
    await client.query(
      `UPDATE payments SET state = $1, updated_at = now(),
        leaf_index = COALESCE($2, leaf_index),
        offramp_id = COALESCE($3, offramp_id),
        offramp_provider = COALESCE($4, offramp_provider),
        receive_address = COALESCE($5, receive_address),
        failure_reason = COALESCE($6, failure_reason)
       WHERE correlation_id = $7::uuid`,
      [
        newState,
        extra?.leaf_index?.toString() ?? null,
        extra?.offramp_id ?? null,
        extra?.offramp_provider ?? null,
        extra?.receive_address?.toLowerCase() ?? null,
        extra?.failure_reason ?? null,
        correlationId
      ]
    );
    await client.query(
      `INSERT INTO payment_transitions (correlation_id, from_state, to_state, reason)
       VALUES ($1::uuid, $2, $3, $4)`,
      [correlationId, fromState, newState, reason ?? null]
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  const p = await db.getPayment(correlationId);
  if (!p) throw new Error("Payment missing after transition");
  return p;
}
