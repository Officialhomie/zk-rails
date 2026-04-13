export type FiatRail = {
  id: string;
  /** Human label for dashboards */
  label: string;
};

export type OfframpQuoteRequest = {
  asset: "cNGN" | "USDC";
  amountMinor: bigint;
  destinationBankCode: string;
  destinationAccount: string;
};

export type OfframpQuote = {
  railId: string;
  feeMinor: bigint;
  etaSeconds: number;
};

export type OfframpPayoutRequest = OfframpQuoteRequest & {
  railId: string;
};

export type OfframpPayoutResult = {
  status: "pending" | "settled" | "failed";
  externalId: string;
};
