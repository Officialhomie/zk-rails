import type { OfframpPayoutRequest, OfframpPayoutResult, OfframpQuote, OfframpQuoteRequest } from "../types.js";
import type { OfframpProvider } from "../router.js";

/** Deterministic fake rail for integration tests and Phase 2 wiring. */
export class StubOfframpProvider implements OfframpProvider {
  readonly id = "stub";

  async quote(req: OfframpQuoteRequest): Promise<OfframpQuote> {
    return {
      railId: this.id,
      feeMinor: 100n,
      etaSeconds: 60
    };
  }

  async payout(req: OfframpPayoutRequest): Promise<OfframpPayoutResult> {
    req;
    return { status: "settled", externalId: `stub_${Date.now()}` };
  }
}
