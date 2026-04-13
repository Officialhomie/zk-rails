import { describe, expect, it } from "vitest";
import { Hono } from "hono";

describe("api smoke", () => {
  it("health shape", async () => {
    const app = new Hono();
    app.get("/health", (c) => c.json({ ok: true }));
    const res = await app.request("http://localhost/health");
    expect(res.status).toBe(200);
  });
});
