import { describe, expect, it } from "vitest";
import { StubOfframpProvider } from "./providers/stub.js";
import { OfframpRouter } from "./router.js";

describe("OfframpRouter", () => {
  it("quotes via stub", async () => {
    const router = new OfframpRouter([new StubOfframpProvider()]);
    const q = await router.quote({
      amountMinor: 1_000_000n,
      bankDetails: { bankCode: "058", accountNumber: "0123456789", accountName: "Test" }
    });
    expect(q.providerId).toBe("stub");
  });

  it("selectProvider returns first provider", async () => {
    const router = new OfframpRouter([new StubOfframpProvider()]);
    const p = router.selectProvider(1n, "058", "normal", 1);
    expect(p.id).toBe("stub");
  });

  it("healthReport merges router activity timestamps", async () => {
    const router = new OfframpRouter([new StubOfframpProvider()]);
    await router.quote({
      amountMinor: 1n,
      bankDetails: { bankCode: "058", accountNumber: "0", accountName: "T" }
    });
    const h = await router.healthReport();
    expect(h[0]!.providerId).toBe("stub");
    expect(h[0]!.lastSuccessfulQuote).not.toBeNull();
  });

  it("initiate uses provider matching quote.providerId", async () => {
    const router = new OfframpRouter([new StubOfframpProvider()]);
    const q = await router.quote({
      amountMinor: 1n,
      bankDetails: { bankCode: "058", accountNumber: "0", accountName: "T" }
    });
    const r = await router.initiate(q, "550e8400-e29b-41d4-a716-446655440000");
    expect(r.providerId).toBe("stub");
  });
});
