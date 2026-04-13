import { describe, expect, it } from "vitest";
import { commitmentRegistryAbi } from "./abi.js";

describe("commitmentRegistryAbi", () => {
  it("exports event fragment", () => {
    expect(commitmentRegistryAbi[0].name).toBe("CommitmentRegistered");
  });
});
