export type BankDetails = { bankCode: string; accountNumber: string; accountName: string };

export type OfframpQuoteRequest = { amountMinor: bigint; bankDetails: BankDetails };

export type OfframpQuote = {
  providerId: string;
  quoteId: string;
  rateNgnPerToken: string;
  feeMinor: bigint;
  etaSeconds: number;
  expiresAt: Date;
  /** Filled by orchestration before initiate (on-chain + Paycrest). */
  amountMinor?: bigint;
  bankDetails?: BankDetails;
  refundAddress?: `0x${string}`;
};

export type InitiationReceipt = {
  initiationId: string;
  providerId: string;
  receiveAddress: string;
  status: string;
};

export type OfframpStatus = {
  state: "pending" | "processing" | "settled" | "failed" | "refunded";
  externalId: string;
  failureReason?: string;
  settledAt?: Date;
};

export type WebhookResult = {
  initiationId: string;
  newStatus: OfframpStatus;
  correlationId?: string;
};

export type ProviderHealth = {
  providerId: string;
  lastSuccessfulQuote: Date | null;
  lastSuccessfulInitiation: Date | null;
  isHealthy: boolean;
};
