import type { Pool } from "pg";
import { createPublicClient, http, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";
import type { OfframpRouter } from "@invipay/offramp";
import { erc20DecimalsAbi } from "./invipayCommitmentsAbi.js";

const PAYCREST_CACHE_MS = 15_000;
const PAYCREST_STALE_AFTER_MS = 10_000;

export async function checkPostgres(pool: Pool): Promise<{ ok: boolean; error?: string }> {
  try {
    await pool.query("SELECT 1");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function checkBaseRpc(rpcUrl: string, chainId: number): Promise<{ ok: boolean; error?: string }> {
  try {
    const chain = chainId === 8453 ? base : baseSepolia;
    const client = createPublicClient({ chain, transport: http(rpcUrl) });
    await client.getBlockNumber();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function checkCngn(
  rpcUrl: string,
  address: Hex,
  chainId: number
): Promise<{ ok: boolean; decimals?: number; error?: string }> {
  try {
    const chain = chainId === 8453 ? base : baseSepolia;
    const client = createPublicClient({ chain, transport: http(rpcUrl) });
    const decimals = await client.readContract({
      address,
      abi: erc20DecimalsAbi,
      functionName: "decimals"
    });
    return { ok: true, decimals: Number(decimals) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

let paycrestCache: { at: number; report: unknown } | null = null;

export async function checkPaycrest(
  router: OfframpRouter
): Promise<{ ok: boolean; report?: unknown; error?: string; stale?: boolean }> {
  const now = Date.now();
  if (paycrestCache && now - paycrestCache.at < PAYCREST_CACHE_MS) {
    return {
      ok: true,
      report: paycrestCache.report,
      stale: now - paycrestCache.at > PAYCREST_STALE_AFTER_MS
    };
  }
  try {
    const report = await router.healthReport();
    paycrestCache = { at: now, report };
    const ok = report.every((r) => r.isHealthy);
    return { ok, report, stale: false };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function runHealthChecks(input: {
  pool: Pool | null;
  rpcUrl: string | undefined;
  chainId: number;
  cngnAddress: Hex | undefined;
  router: OfframpRouter;
}): Promise<{ ok: boolean; components: Record<string, unknown> }> {
  const components: Record<string, unknown> = {};

  if (input.pool) {
    components.postgres = await checkPostgres(input.pool);
  } else {
    components.postgres = { ok: false, error: "DATABASE_URL not configured" };
  }

  if (input.rpcUrl) {
    components.baseRpc = await checkBaseRpc(input.rpcUrl, input.chainId);
  } else {
    components.baseRpc = { ok: false, error: "RPC_URL not configured" };
  }

  if (input.rpcUrl && input.cngnAddress) {
    components.cngn = await checkCngn(input.rpcUrl, input.cngnAddress, input.chainId);
  } else {
    components.cngn = { ok: false, error: "RPC_URL or CNGN_ADDRESS missing" };
  }

  components.paycrest = await checkPaycrest(input.router);

  const ok = Object.values(components).every((c) => (c as { ok: boolean }).ok);
  return { ok, components };
}
