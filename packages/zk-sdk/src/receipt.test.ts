import { describe, expect, it } from "vitest";
import { formatReceiptWitnessForProver } from "./receipt.js";

describe("formatReceiptWitnessForProver", () => {
  it("stringifies fields", () => {
    const out = formatReceiptWitnessForProver({
      senderId: 1n,
      recipientId: 2n,
      salt: 3n,
      amount: 840000n,
      timestamp: 1733000000n
    });
    expect(out.amount).toBe("840000");
  });
});
