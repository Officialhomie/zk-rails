import { describe, expect, it } from "vitest";
import { signInstruction, verifyInstruction } from "./hmac.js";

describe("hmac instruction", () => {
  it("round-trip verify", () => {
    const s = signInstruction("550e8400-e29b-41d4-a716-446655440000", "secret");
    expect(verifyInstruction("550e8400-e29b-41d4-a716-446655440000", s, "secret")).toBe(true);
  });

  it("tamper detection", () => {
    const s = signInstruction("id-1", "secret");
    expect(verifyInstruction("id-2", s, "secret")).toBe(false);
  });
});
