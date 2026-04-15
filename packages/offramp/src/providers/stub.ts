import { randomUUID } from "node:crypto";
import type {
  InitiationReceipt,
  OfframpQuote,
  OfframpQuoteRequest,
  OfframpStatus,
  ProviderHealth,
  WebhookResult
} from "../types.js";
import type { OfframpProvider } from "../router.js";

/** Deterministic fake rail for integration tests and local dev. */
export class StubOfframpProvider implements OfframpProvider {
  readonly id = "stub";

  async quote(req: OfframpQuoteRequest): Promise<OfframpQuote> {
    return {
      providerId: this.id,
      quoteId: `stub_quote_${randomUUID()}`,
      rateNgnPerToken: "1500",
      feeMinor: 100n,
      etaSeconds: 60,
      expiresAt: new Date(Date.now() + 300_000)
    };
  }

  async initiate(quote: OfframpQuote, correlationId: string): Promise<InitiationReceipt> {
    quote;
    return {
      initiationId: `stub_${correlationId.slice(0, 8)}`,
      providerId: this.id,
      receiveAddress: "0x0000000000000000000000000000000000000001",
      status: "initiated"
    };
  }

  async status(initiationId: string): Promise<OfframpStatus> {
    return {
      state: "settled",
      externalId: initiationId,
      settledAt: new Date()
    };
  }

  async webhook(payload: string, _signature: string | undefined): Promise<WebhookResult | null> {
    try {
      const j = JSON.parse(payload) as {
        initiationId?: string;
        correlationId?: string;
        stubWebhook?: boolean;
      };
      if (!j.stubWebhook || !j.initiationId) return null;
      return {
        initiationId: j.initiationId,
        correlationId: j.correlationId,
        newStatus: { state: "settled", externalId: j.initiationId, settledAt: new Date() }
      };
    } catch {
      return null;
    }
  }

  async health(): Promise<ProviderHealth> {
    return {
      providerId: this.id,
      lastSuccessfulQuote: new Date(),
      lastSuccessfulInitiation: new Date(),
      isHealthy: true
    };
  }
}
