import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { OfframpRouter, StubOfframpProvider } from "@commitrail/offramp";
import { parseServiceEnv } from "@commitrail/shared";
import { readNextCommitmentId } from "./registry.js";

const env = parseServiceEnv(process.env);

const app = new Hono();

const router = new OfframpRouter([new StubOfframpProvider()]);

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "commitrail-api",
    env: env.NODE_ENV
  })
);

/** Read-only peek at onchain cursor; requires RPC_URL + COMMITMENT_REGISTRY_ADDRESS. */
app.get("/registry/next-id", async (c) => {
  const rpc = process.env.RPC_URL;
  const reg = process.env.COMMITMENT_REGISTRY_ADDRESS;
  if (!rpc || !reg) {
    return c.json({ error: "RPC_URL and COMMITMENT_REGISTRY_ADDRESS required" }, 503);
  }
  const nextId = await readNextCommitmentId(rpc, reg as `0x${string}`);
  return c.json({ nextId: nextId.toString() });
});

app.get("/offramp/quote", async (c) => {
  const q = await router.quote({
    asset: "cNGN",
    amountMinor: 1_000_000n,
    destinationBankCode: "058",
    destinationAccount: "0000000000"
  });
  return c.json({
    railId: q.railId,
    feeMinor: q.feeMinor.toString(),
    etaSeconds: q.etaSeconds
  });
});

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port });
console.log(`commitrail api listening on :${port}`);
