import type {
  BankDetails,
  InitiationReceipt,
  OfframpQuote,
  OfframpQuoteRequest,
  OfframpStatus,
  ProviderHealth,
  WebhookResult
} from "./types.js";

export interface OfframpProvider {
  readonly id: string;
  quote(req: OfframpQuoteRequest): Promise<OfframpQuote>;
  initiate(quote: OfframpQuote, correlationId: string): Promise<InitiationReceipt>;
  status(initiationId: string): Promise<OfframpStatus>;
  webhook(payload: string, signature: string | undefined): Promise<WebhookResult | null>;
  health(): Promise<ProviderHealth>;
}

type ProviderMeta = {
  lastQuote: Date | null;
  lastInitiation: Date | null;
};

export class OfframpRouter {
  private readonly meta = new Map<string, ProviderMeta>();

  constructor(private readonly providers: OfframpProvider[]) {
    for (const p of providers) {
      this.meta.set(p.id, { lastQuote: null, lastInitiation: null });
    }
  }

  /** v1: always Paycrest/stub single provider; params reserved for future scoring. */
  selectProvider(
    _amount: bigint,
    _bankCode: string,
    _urgency: "normal" | "high",
    _historicalReliability: number
  ): OfframpProvider {
    _amount;
    _bankCode;
    _urgency;
    _historicalReliability;
    if (this.providers.length === 0) throw new Error("No offramp providers configured");
    return this.providers[0]!;
  }

  private _touchQuote(id: string): void {
    const m = this.meta.get(id);
    if (m) m.lastQuote = new Date();
  }

  private _touchInitiation(id: string): void {
    const m = this.meta.get(id);
    if (m) m.lastInitiation = new Date();
  }

  async quote(req: OfframpQuoteRequest): Promise<OfframpQuote> {
    const p = this.selectProvider(req.amountMinor, req.bankDetails.bankCode, "normal", 1);
    const q = await p.quote(req);
    this._touchQuote(p.id);
    return q;
  }

  async initiate(quote: OfframpQuote, correlationId: string): Promise<InitiationReceipt> {
    const p = this.providers.find((x) => x.id === quote.providerId);
    if (!p) throw new Error(`Unknown provider: ${quote.providerId}`);
    const r = await p.initiate(quote, correlationId);
    this._touchInitiation(p.id);
    return r;
  }

  async status(initiationId: string, providerId: string): Promise<OfframpStatus> {
    const p = this.providers.find((x) => x.id === providerId);
    if (!p) throw new Error(`Unknown provider: ${providerId}`);
    return p.status(initiationId);
  }

  async webhook(payload: string, signature: string | undefined, providerId: string): Promise<WebhookResult | null> {
    const p = this.providers.find((x) => x.id === providerId);
    if (!p) return null;
    return p.webhook(payload, signature);
  }

  /** Try each provider until one accepts the webhook (signature + payload). */
  async dispatchWebhook(payload: string, signature: string | undefined): Promise<WebhookResult | null> {
    for (const p of this.providers) {
      const r = await p.webhook(payload, signature);
      if (r) return r;
    }
    return null;
  }

  async healthReport(): Promise<ProviderHealth[]> {
    return Promise.all(
      this.providers.map(async (p) => {
        const h = await p.health();
        const m = this.meta.get(p.id);
        const lastQ = m?.lastQuote ?? h.lastSuccessfulQuote;
        const lastI = m?.lastInitiation ?? h.lastSuccessfulInitiation;
        return {
          providerId: p.id,
          lastSuccessfulQuote: lastQ,
          lastSuccessfulInitiation: lastI,
          isHealthy: h.isHealthy
        };
      })
    );
  }

  /** Cached-style health for HTTP handlers (60s cache left to caller). */
  getProviderTimestamps(): Record<string, ProviderMeta> {
    const out: Record<string, ProviderMeta> = {};
    for (const [k, v] of this.meta) out[k] = { ...v };
    return out;
  }
}
