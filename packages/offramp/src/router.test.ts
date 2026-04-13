import { describe, expect, it } from "vitest";
import { StubOfframpProvider } from "./providers/stub.js";
import { OfframpRouter } from "./router.js";

describe("OfframpRouter", () => {
  it("quotes via stub", async () => {
    const router = new OfframpRouter([new StubOfframpProvider()]);
    const q = await router.quote({
      asset: "cNGN",
      amountMinor: 1_000_000n,
      destinationBankCode: "058",
      destinationAccount: "0123456789"
    });
    expect(q.railId).toBe("stub");
  });
});
