import { describe, expect, it } from "vitest";
import { parseServiceEnv } from "./env.js";

describe("parseServiceEnv", () => {
  it("applies defaults", () => {
    const e = parseServiceEnv({});
    expect(e.NODE_ENV).toBe("development");
  });
});
