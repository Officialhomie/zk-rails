import { describe, expect, it, vi, afterEach } from "vitest";
import { PaycrestProvider } from "./paycrest.js";

describe("PaycrestProvider", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.useRealTimers();
  });

  it("quote parses rate from JSON", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { rate: "1650.5", senderFee: "0" } }), { status: 200 })
    ) as unknown as typeof fetch;

    const p = new PaycrestProvider({ apiKey: "k", webhookSecret: "s" });
    const q = await p.quote({
      amountMinor: 1_000_000_000_000_000_000n,
      bankDetails: { bankCode: "058", accountNumber: "1", accountName: "X" }
    });
    expect(q.rateNgnPerToken).toBe("1650.5");
    expect(q.providerId).toBe("paycrest");
  });

  it("webhook rejects invalid signature", async () => {
    globalThis.fetch = origFetch;
    const p = new PaycrestProvider({ apiKey: "k", webhookSecret: "secret" });
    const body = JSON.stringify({ type: "payment_order.settled", data: { id: "o1", status: "settled" } });
    const res = await p.webhook(body, "deadbeef");
    expect(res).toBeNull();
  });

  it("webhook accepts valid HMAC hex", async () => {
    const { createHmac } = await import("node:crypto");
    globalThis.fetch = origFetch;
    const secret = "whsec";
    const p = new PaycrestProvider({ apiKey: "k", webhookSecret: secret });
    const body = JSON.stringify({
      type: "payment_order.settled",
      data: { id: "ord1", status: "settled", reference: "ref-1" }
    });
    const sig = createHmac("sha256", secret).update(body, "utf8").digest("hex");
    const res = await p.webhook(body, sig);
    expect(res?.initiationId).toBe("ord1");
    expect(res?.newStatus.state).toBe("settled");
  });

  it("initiate posts order payload", async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      expect(String(url)).toContain("/sender/orders");
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.reference).toBe("corr-1");
      expect(body.destination.recipient.institution).toBe("058");
      return new Response(
        JSON.stringify({
          data: {
            id: "oid",
            receiveAddress: "0x1111111111111111111111111111111111111111",
            status: "initiated"
          }
        }),
        { status: 201 }
      );
    }) as unknown as typeof fetch;

    const p = new PaycrestProvider({ apiKey: "k", webhookSecret: "s" });
    const r = await p.initiate(
      {
        providerId: "paycrest",
        quoteId: "q",
        rateNgnPerToken: "1",
        feeMinor: 0n,
        etaSeconds: 1,
        expiresAt: new Date(),
        amountMinor: 10n ** 18n,
        bankDetails: { bankCode: "058", accountNumber: "0123", accountName: "A" },
        refundAddress: "0x1111111111111111111111111111111111111111"
      },
      "corr-1"
    );
    expect(r.initiationId).toBe("oid");
  });
});
