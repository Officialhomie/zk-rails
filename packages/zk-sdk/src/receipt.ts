/**
 * Witness inputs for `packages/circuits/commitrail_circuits` (Pedersen commitment).
 * Field elements are decimal strings or bigints compatible with Noir `Field`.
 */
export type ReceiptWitness = {
  senderId: bigint;
  recipientId: bigint;
  salt: bigint;
  /** Public in circuit */
  amount: bigint;
  /** Public in circuit */
  timestamp: bigint;
};

/** Serializes witness for `nargo execute` / prover integration (Barretenberg pipeline). */
export function formatReceiptWitnessForProver(w: ReceiptWitness): Record<string, string> {
  return {
    sender_id: w.senderId.toString(),
    recipient_id: w.recipientId.toString(),
    salt: w.salt.toString(),
    amount: w.amount.toString(),
    timestamp: w.timestamp.toString()
  };
}
