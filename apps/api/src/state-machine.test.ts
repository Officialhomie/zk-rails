import { describe, expect, it } from "vitest";
import { canTransition } from "./state-machine.js";

describe("state machine rules", () => {
  it("allows QUOTED -> ONCHAIN_PENDING", () => {
    expect(canTransition("QUOTED", "ONCHAIN_PENDING")).toBe(true);
  });

  it("rejects QUOTED -> OFFRAMP_SETTLED", () => {
    expect(canTransition("QUOTED", "OFFRAMP_SETTLED")).toBe(false);
  });

  it("allows OFFRAMP_PENDING -> OFFRAMP_SETTLED", () => {
    expect(canTransition("OFFRAMP_PENDING", "OFFRAMP_SETTLED")).toBe(true);
  });

  it("allows OFFRAMP_PENDING -> ONCHAIN_CONFIRMED (rollback after failed offramp initiate)", () => {
    expect(canTransition("OFFRAMP_PENDING", "ONCHAIN_CONFIRMED")).toBe(true);
  });
});
