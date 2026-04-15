export const PaymentStates = [
  "QUOTED",
  "ONCHAIN_PENDING",
  "ONCHAIN_CONFIRMED",
  "OFFRAMP_PENDING",
  "OFFRAMP_SETTLED",
  "OFFRAMP_FAILED",
  "REFUND_PENDING",
  "REFUNDED"
] as const;

export type PaymentState = (typeof PaymentStates)[number];

export type BankDetails = {
  bankCode: string;
  accountNumber: string;
  accountName: string;
};

export type PaymentRow = {
  id: number;
  correlation_id: string;
  payer_wallet: string;
  recipient_bank: BankDetails;
  amount_minor: string;
  memo: string | null;
  state: PaymentState;
  commitment: string;
  leaf_index: string | null;
  offramp_id: string | null;
  offramp_provider: string | null;
  receive_address: string | null;
  failure_reason: string | null;
  idempotency_hash: string | null;
  offramp_callback_sent: boolean;
  created_at: Date;
  updated_at: Date;
};

/** Database payment row (plan name: `Payment`). */
export type Payment = PaymentRow;

export type PaymentTransitionRow = {
  id: number;
  correlation_id: string;
  from_state: PaymentState;
  to_state: PaymentState;
  reason: string | null;
  created_at: Date;
};

export type PaymentTransition = {
  fromState: PaymentState;
  toState: PaymentState;
  reason?: string;
};
