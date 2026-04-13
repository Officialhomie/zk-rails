import type { OfframpPayoutRequest, OfframpPayoutResult, OfframpQuote, OfframpQuoteRequest } from "./types.js";

export interface OfframpProvider {
  readonly id: string;
  quote(req: OfframpQuoteRequest): Promise<OfframpQuote>;
  payout(req: OfframpPayoutRequest): Promise<OfframpPayoutResult>;
}

/** Picks best quote; Phase 4 adds failover and health scoring. */
export class OfframpRouter {
  constructor(private readonly providers: OfframpProvider[]) {}

  async quote(req: OfframpQuoteRequest): Promise<OfframpQuote> {
    if (this.providers.length === 0) throw new Error("No offramp providers configured");
    const quotes = await Promise.all(this.providers.map((p) => p.quote(req)));
    return quotes.sort((a, b) => Number(a.feeMinor - b.feeMinor))[0]!;
  }

  async payout(req: OfframpPayoutRequest): Promise<OfframpPayoutResult> {
    const provider = this.providers.find((p) => p.id === req.railId);
    if (!provider) throw new Error(`Unknown rail: ${req.railId}`);
    return provider.payout(req);
  }
}
