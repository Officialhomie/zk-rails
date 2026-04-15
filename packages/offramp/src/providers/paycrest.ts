import { createHmac, timingSafeEqual } from "node:crypto";
import { isAddress } from "viem";
import {
  PAYCREST_DEFAULT_BASE_URL,
  PAYCREST_FIAT_NGN,
  PAYCREST_NETWORK,
  PAYCREST_TOKEN_CNGN
} from "@invipay/shared";
import type {
  InitiationReceipt,
  OfframpQuote,
  OfframpQuoteRequest,
  OfframpStatus,
  ProviderHealth,
  WebhookResult
} from "../types.js";
import type { OfframpProvider } from "../router.js";

export class PaycrestApiError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = "PaycrestApiError";
  }
}

export type PaycrestProviderConfig = {
  apiKey: string;
  webhookSecret: string;
  baseUrl?: string;
};

const TIMEOUT_MS = 30_000;
const BACKOFF_MS = [1000, 3000, 9000];

function minorToMajorString(amountMinor: bigint, decimals = 18): string {
  const base = 10n ** BigInt(decimals);
  const whole = amountMinor / base;
  const frac = amountMinor % base;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}.${fracStr}`;
}

function mapPaycrestStatus(s: string): OfframpStatus["state"] {
  const x = s.toLowerCase();
  if (x === "settled" || x === "validated") return "settled";
  if (x === "refunded") return "refunded";
  if (x === "cancelled" || x === "expired" || x === "failed") return "failed";
  return "processing";
}

function validateRateString(rateNgnPerToken: string): void {
  if (!rateNgnPerToken || typeof rateNgnPerToken !== "string" || !rateNgnPerToken.trim()) {
    throw new PaycrestApiError("Paycrest rate is empty", "RATE_EMPTY");
  }
  const n = Number(rateNgnPerToken.replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) {
    throw new PaycrestApiError("Paycrest rate is not a positive number", "RATE_INVALID");
  }
}

function validateReceiveAddress(addr: string): void {
  const a = addr.trim();
  if (!a || a === "0x" || !isAddress(a as `0x${string}`)) {
    throw new PaycrestApiError("Paycrest receiveAddress is not a valid EVM address", "ADDRESS_INVALID");
  }
}

export class PaycrestProvider implements OfframpProvider {
  readonly id = "paycrest";
  private readonly apiKey: string;
  private readonly webhookSecret: string;
  private readonly baseUrl: string;
  private lastRateOk: Date | null = null;

  constructor(cfg: PaycrestProviderConfig) {
    this.apiKey = cfg.apiKey;
    this.webhookSecret = cfg.webhookSecret;
    this.baseUrl = (cfg.baseUrl ?? PAYCREST_DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  private async fetchWithRetry(
    path: string,
    init: RequestInit & { skipAuth?: boolean }
  ): Promise<Response> {
    const { skipAuth, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (!skipAuth) headers.set("API-Key", this.apiKey);

    let lastErr: unknown;
    for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          ...rest,
          headers,
          signal: ctrl.signal
        });
        clearTimeout(t);
        if (res.status === 429 || res.status >= 500) {
          if (attempt < BACKOFF_MS.length) {
            await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]!));
            continue;
          }
        }
        return res;
      } catch (e) {
        clearTimeout(t);
        lastErr = e;
        if (attempt < BACKOFF_MS.length) {
          await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt]!));
          continue;
        }
      }
    }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new PaycrestApiError(`Paycrest request failed after retries: ${msg}`, "FETCH_FAILED");
  }

  async quote(req: OfframpQuoteRequest): Promise<OfframpQuote> {
    const amountStr = minorToMajorString(req.amountMinor);
    const path = `/rates/${PAYCREST_NETWORK}/${PAYCREST_TOKEN_CNGN}/${amountStr}/${PAYCREST_FIAT_NGN}`;
    const res = await this.fetchWithRetry(path, { method: "GET", skipAuth: true });
    if (!res.ok) throw new PaycrestApiError(`Paycrest rate error: HTTP ${res.status}`, "RATE_HTTP");
    let json: Record<string, unknown>;
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new PaycrestApiError("Paycrest rate response is not JSON", "RATE_JSON");
    }
    this.lastRateOk = new Date();
    const data = (json.data ?? json) as Record<string, unknown>;
    const rateRaw =
      data.rate ?? data.exchangeRate ?? data.ngnPerToken ?? data.price ?? json.rate;
    if (rateRaw == null) {
      throw new PaycrestApiError("Paycrest rate response missing rate field", "RATE_MISSING");
    }
    const rateNgnPerToken = String(rateRaw).trim();
    validateRateString(rateNgnPerToken);
    const feeMinor =
      data.senderFee != null ? BigInt(String(data.senderFee).replace(/\D/g, "") || "0") : 0n;
    return {
      providerId: this.id,
      quoteId: `paycrest_${Date.now()}`,
      rateNgnPerToken,
      feeMinor,
      etaSeconds: Number(data.etaSeconds ?? 600),
      expiresAt: new Date(Date.now() + 300_000)
    };
  }

  async initiate(quote: OfframpQuote, correlationId: string): Promise<InitiationReceipt> {
    const amountMinor = quote.amountMinor;
    const bank = quote.bankDetails;
    const refund = quote.refundAddress ?? "0x0000000000000000000000000000000000000000";
    if (amountMinor == null || !bank) {
      throw new PaycrestApiError("Paycrest initiate requires amountMinor and bankDetails on quote", "INIT_INPUT");
    }
    const res = await this.fetchWithRetry("/sender/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: minorToMajorString(amountMinor),
        reference: correlationId,
        source: {
          type: "crypto",
          currency: PAYCREST_TOKEN_CNGN,
          network: PAYCREST_NETWORK,
          refundAddress: refund
        },
        destination: {
          type: "fiat",
          currency: PAYCREST_FIAT_NGN,
          recipient: {
            institution: bank.bankCode,
            accountIdentifier: bank.accountNumber
          }
        }
      })
    });
    if (!res.ok) {
      const t = await res.text();
      throw new PaycrestApiError(`Paycrest initiate failed: HTTP ${res.status} ${t.slice(0, 200)}`, "INIT_HTTP");
    }
    let json: { data?: Record<string, unknown> };
    try {
      json = (await res.json()) as { data?: Record<string, unknown> };
    } catch {
      throw new PaycrestApiError("Paycrest initiate response is not JSON", "INIT_JSON");
    }
    const d = json.data ?? {};
    const id = String(d.id ?? "").trim();
    if (!id) throw new PaycrestApiError("Paycrest order missing id", "INIT_ID");
    const receiveRaw = String(d.receiveAddress ?? d.depositAddress ?? "").trim();
    validateReceiveAddress(receiveRaw);
    return {
      initiationId: id,
      providerId: this.id,
      receiveAddress: receiveRaw,
      status: String(d.status ?? "initiated")
    };
  }

  async status(initiationId: string): Promise<OfframpStatus> {
    const res = await this.fetchWithRetry(`/sender/orders/${initiationId}`, { method: "GET" });
    if (!res.ok) throw new PaycrestApiError(`Paycrest status error: HTTP ${res.status}`, "STATUS_HTTP");
    let json: { data?: Record<string, unknown> };
    try {
      json = (await res.json()) as { data?: Record<string, unknown> };
    } catch {
      throw new PaycrestApiError("Paycrest status response is not JSON", "STATUS_JSON");
    }
    const d = json.data ?? {};
    if (typeof d !== "object" || d === null) {
      throw new PaycrestApiError("Paycrest status data missing", "STATUS_SHAPE");
    }
    const st = String(d.status ?? "pending");
    return {
      state: mapPaycrestStatus(st),
      externalId: initiationId,
      failureReason: d.failureReason != null ? String(d.failureReason) : undefined,
      settledAt: st === "settled" ? new Date() : undefined
    };
  }

  webhookVerifySignature(rawBody: string, signature: string | undefined): boolean {
    if (!signature) return false;
    const expected = createHmac("sha256", this.webhookSecret).update(rawBody, "utf8").digest("hex");
    const sig = signature.trim().toLowerCase().replace(/^sha256=/, "");
    try {
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(sig, "hex");
      if (a.length !== b.length) return false;
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  async webhook(payload: string, signature: string | undefined): Promise<WebhookResult | null> {
    if (!this.webhookVerifySignature(payload, signature)) return null;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return null;
    }
    const type = String(j.type ?? j.event ?? "");
    const data = (j.data ?? j) as Record<string, unknown>;
    if (typeof data !== "object" || data === null) return null;
    const id = String(data.id ?? data.orderId ?? "").trim();
    if (!id) return null;
    const correlationId = data.reference != null ? String(data.reference) : undefined;
    const st = String(data.status ?? "pending");
    let state: OfframpStatus["state"] = mapPaycrestStatus(st);
    if (type.includes("refunded")) state = "refunded";
    if (type.includes("expired")) state = "failed";
    return {
      initiationId: id,
      correlationId,
      newStatus: {
        state,
        externalId: id,
        settledAt: state === "settled" ? new Date() : undefined,
        failureReason: data.failureReason != null ? String(data.failureReason) : undefined
      }
    };
  }

  async health(): Promise<ProviderHealth> {
    try {
      const res = await this.fetchWithRetry(
        `/rates/${PAYCREST_NETWORK}/${PAYCREST_TOKEN_CNGN}/1/${PAYCREST_FIAT_NGN}`,
        { method: "GET", skipAuth: true }
      );
      const ok = res.ok;
      if (ok) this.lastRateOk = new Date();
      return {
        providerId: this.id,
        lastSuccessfulQuote: this.lastRateOk,
        lastSuccessfulInitiation: null,
        isHealthy: ok
      };
    } catch {
      return {
        providerId: this.id,
        lastSuccessfulQuote: this.lastRateOk,
        lastSuccessfulInitiation: null,
        isHealthy: false
      };
    }
  }
}
