import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { z } from "zod";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { createPublicClient, formatUnits, getAddress, http, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";
import { finished } from "node:stream/promises";
import {
  OfframpRouter,
  PaycrestProvider,
  StubOfframpProvider
} from "@invipay/offramp";
import { parseServiceEnv, getChainConfig, CHAIN_ID_BASE_SEPOLIA } from "@invipay/shared";
import { readNextCommitmentId } from "./registry.js";
import { erc20DecimalsAbi } from "./invipayCommitmentsAbi.js";
import { PaymentDb } from "./db.js";
import { requestMiddleware, type ApiVariables } from "./middleware.js";
import { rootLogger } from "./logger.js";
import { runHealthChecks } from "./health.js";
import { startStuckPaymentCron } from "./cron.js";
import { timingSafeEqualUtf8 } from "./secrets.js";
import { ok, fail, type ApiResponse } from "./api-response.js";
import {
  initiatePayment,
  initiateOfframp,
  handleWebhook,
  getPaymentDetail,
  flushDeferredWebhooks,
  initiateRefundForCorrelation
} from "./payments.js";

const env = parseServiceEnv(process.env);
const chainId = env.CHAIN_ID ?? CHAIN_ID_BASE_SEPOLIA;

let effectiveCngn!: Hex;

const paycrestConfigured = !!(process.env.PAYCREST_API_KEY?.trim() && process.env.PAYCREST_WEBHOOK_SECRET?.trim());

function buildRouter(): OfframpRouter {
  const key = process.env.PAYCREST_API_KEY;
  const wh = process.env.PAYCREST_WEBHOOK_SECRET;
  if (key && wh) {
    return new OfframpRouter([new PaycrestProvider({ apiKey: key, webhookSecret: wh })]);
  }
  return new OfframpRouter([new StubOfframpProvider()]);
}

const offrampRouter = buildRouter();
const dbUrl = process.env.DATABASE_URL;
const paymentDb = dbUrl ? new PaymentDb(dbUrl) : null;

const invipayCommitmentsAddress = process.env.INVIPAY_COMMITMENTS_ADDRESS as Hex | undefined;
const offrampTarget =
  (process.env.OFFRAMP_ROUTER_ADDRESS as Hex | undefined) ?? invipayCommitmentsAddress;
const hmacSecret = process.env.HMAC_SECRET?.trim() ?? "";
const apiPublicUrl = process.env.API_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 8787}`;
const internalSecret = process.env.INTERNAL_OFFRAMP_SECRET?.trim() ?? "";
const refundPrivateKey = process.env.REFUND_PRIVATE_KEY as Hex | undefined;

let cngnDecimals = 18;

const app = new Hono<{ Variables: ApiVariables }>();
app.use("*", requestMiddleware);

const initiateSchema = z.object({
  payerWallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  recipientWallet: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
  recipientBank: z.object({
    bankCode: z.string().min(1).max(20),
    accountNumber: z.string().min(1).max(30),
    accountName: z.string().min(1).max(256)
  }),
  amountMinor: z
    .string()
    .regex(/^\d+$/)
    .refine((v) => BigInt(v) > 0n, "amount must be positive"),
  memo: z.string().max(500).optional()
});

function assertPaymentEnv(): void {
  if (!process.env.DATABASE_URL) return;
  if (!hmacSecret) {
    throw new Error("HMAC_SECRET is required when DATABASE_URL is set");
  }
  if (!internalSecret) {
    throw new Error("INTERNAL_OFFRAMP_SECRET is required when DATABASE_URL is set");
  }
}

function verifyInternalSecret(c: { req: { header: (n: string) => string | undefined } }): boolean {
  const provided = c.req.header("x-internal-secret") ?? "";
  return timingSafeEqualUtf8(provided, internalSecret);
}

app.get("/health", async (c) => {
  const report = await runHealthChecks({
    pool: paymentDb?.pool ?? null,
    rpcUrl: process.env.RPC_URL,
    chainId,
    cngnAddress: effectiveCngn,
    router: offrampRouter
  });
  return c.json(report, report.ok ? 200 : 503);
});

app.get("/offramp/health", async (c) => {
  const report = await offrampRouter.healthReport();
  return c.json(ok({ providers: report }) satisfies ApiResponse<{ providers: unknown }>);
});

app.get("/registry/next-id", async (c) => {
  const reg = process.env.COMMITMENT_REGISTRY_ADDRESS;
  const rpc = process.env.RPC_URL;
  if (!rpc || !reg) {
    return c.json(fail("REGISTRY_CONFIG", "Service misconfigured"), 503);
  }
  try {
    const nextId = await readNextCommitmentId(rpc, reg as Hex);
    return c.json(ok({ nextId: nextId.toString() }));
  } catch (e) {
    c.var.logger.error("registry_next_id_failed", { error: String(e) });
    return c.json(fail("REGISTRY_READ_FAILED", "Unable to read registry"), 503);
  }
});

app.get("/offramp/quote", async (c) => {
  try {
    const q = await offrampRouter.quote({
      amountMinor: 1_000_000n,
      bankDetails: { bankCode: "058", accountNumber: "0000000000", accountName: "Sample" }
    });
    return c.json(
      ok({
        providerId: q.providerId,
        quoteId: q.quoteId,
        rateNgnPerToken: q.rateNgnPerToken,
        feeMinor: q.feeMinor.toString(),
        etaSeconds: q.etaSeconds
      })
    );
  } catch (e) {
    c.var.logger.error("offramp_quote_failed", { error: e instanceof Error ? e.message : String(e) });
    return c.json(fail("OFFRAMP_QUOTE_FAILED", "Could not load quote"), 502);
  }
});

app.post("/payments/initiate", async (c) => {
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  if (!invipayCommitmentsAddress || !offrampTarget) {
    return c.json(fail("NO_INVIPAY_COMMITMENTS", "INVIPAY_COMMITMENTS_ADDRESS required"), 503);
  }

  const idemHeader = c.req.header("Idempotency-Key") ?? c.req.header("idempotency-key");

  let body: z.infer<typeof initiateSchema>;
  try {
    const parsed = initiateSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json(fail("VALIDATION_ERROR", "Invalid request body"), 400);
    }
    body = parsed.data;
  } catch {
    return c.json(fail("VALIDATION_ERROR", "Invalid JSON body"), 400);
  }

  const payerWallet = getAddress(body.payerWallet) as `0x${string}`;
  const recipientWallet = (body.recipientWallet
    ? getAddress(body.recipientWallet)
    : payerWallet) as `0x${string}`;

  try {
    const out = await initiatePayment(
      paymentDb,
      offrampRouter,
      invipayCommitmentsAddress,
      offrampTarget,
      hmacSecret,
      {
        payerWallet,
        recipientWallet,
        bankDetails: body.recipientBank,
        amountMinor: BigInt(body.amountMinor),
        memo: body.memo,
        idempotencyKeyHeader: idemHeader
      }
    );
    const payload = {
      correlationId: out.correlationId,
      quote: {
        providerId: out.quote.providerId,
        quoteId: out.quote.quoteId,
        rateNgnPerToken: out.quote.rateNgnPerToken,
        feeMinor: out.quote.feeMinor.toString(),
        etaSeconds: out.quote.etaSeconds
      },
      onchainInstruction: out.onchainInstruction,
      hmac: out.hmac,
      commitment: out.commitment,
      timestampSec: out.timestampSec.toString(),
      idempotent: out.idempotent === true
    };
    return c.json(ok(payload));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    c.var.logger.error("initiate_failed", { error: msg });
    if (msg === "DUPLICATE_COMMITMENT") {
      return c.json(fail("DUPLICATE_COMMITMENT", "This payment commitment already exists"), 409);
    }
    return c.json(fail("INITIATE_FAILED", "Payment initiation failed. Please retry or contact support."), 500);
  }
});

app.get("/payments/:correlationId", async (c) => {
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  const id = c.req.param("correlationId");
  const detail = await getPaymentDetail(paymentDb, id);
  if (!detail) return c.json(fail("NOT_FOUND", "Payment not found"), 404);
  return c.json(
    ok({
      payment: {
        ...detail.payment,
        amount_minor: detail.payment.amount_minor,
        recipient_bank: detail.payment.recipient_bank
      },
      transitions: detail.transitions
    })
  );
});

app.post("/webhooks/paycrest", async (c) => {
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  const raw = await c.req.text();
  const sig = c.req.header("X-Paycrest-Signature") ?? c.req.header("x-paycrest-signature");
  if (paycrestConfigured && !sig?.trim()) {
    return c.json(fail("MISSING_SIGNATURE", "Missing X-Paycrest-Signature header"), 401);
  }
  try {
    const res = await handleWebhook(paymentDb, offrampRouter, raw, sig);
    if (!res.ok) {
      return c.json(fail("WEBHOOK_REJECTED", "Webhook could not be processed"), 400);
    }
    return c.json(ok({ processed: true, duplicate: "duplicate" in res && res.duplicate }));
  } catch (e) {
    c.var.logger.error("webhook_failed", { error: e instanceof Error ? e.message : String(e) });
    return c.json(fail("WEBHOOK_FAILED", "Webhook processing failed"), 500);
  }
});

app.post("/internal/trigger-offramp", async (c) => {
  if (!internalSecret) return c.json(fail("NO_INTERNAL_SECRET", "INTERNAL_OFFRAMP_SECRET not configured"), 503);
  if (!verifyInternalSecret(c)) return c.json(fail("UNAUTHORIZED", "Unauthorized"), 401);
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  let body: { correlationId?: string };
  try {
    body = (await c.req.json()) as { correlationId?: string };
  } catch {
    return c.json(fail("VALIDATION_ERROR", "Invalid JSON"), 400);
  }
  if (!body.correlationId) return c.json(fail("VALIDATION_ERROR", "correlationId required"), 400);
  try {
    const r = await initiateOfframp(paymentDb, offrampRouter, body.correlationId);
    const flushed = await flushDeferredWebhooks(paymentDb, body.correlationId);
    return c.json(
      ok({
        receiveAddress: r.receiveAddress,
        initiationId: r.initiationId,
        duplicate: "duplicate" in r && r.duplicate,
        deferredWebhooksFlushed: flushed
      })
    );
  } catch (e) {
    c.var.logger.error("trigger_offramp_failed", { error: e instanceof Error ? e.message : String(e) });
    return c.json(fail("TRIGGER_OFFRAMP_FAILED", "Could not start offramp"), 500);
  }
});

app.post("/internal/flush-deferred-webhooks", async (c) => {
  if (!internalSecret) return c.json(fail("NO_INTERNAL_SECRET", "INTERNAL_OFFRAMP_SECRET not configured"), 503);
  if (!verifyInternalSecret(c)) return c.json(fail("UNAUTHORIZED", "Unauthorized"), 401);
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  let body: { correlationId?: string };
  try {
    body = (await c.req.json()) as { correlationId?: string };
  } catch {
    return c.json(fail("VALIDATION_ERROR", "Invalid JSON"), 400);
  }
  if (!body.correlationId) return c.json(fail("VALIDATION_ERROR", "correlationId required"), 400);
  try {
    const n = await flushDeferredWebhooks(paymentDb, body.correlationId);
    return c.json(ok({ flushed: n }));
  } catch (e) {
    c.var.logger.error("flush_deferred_failed", { error: e instanceof Error ? e.message : String(e) });
    return c.json(fail("FLUSH_FAILED", "Could not flush deferred webhooks"), 500);
  }
});

app.post("/internal/refund/:correlationId", async (c) => {
  if (!internalSecret) return c.json(fail("NO_INTERNAL_SECRET", "INTERNAL_OFFRAMP_SECRET not configured"), 503);
  if (!verifyInternalSecret(c)) return c.json(fail("UNAUTHORIZED", "Unauthorized"), 401);
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  if (!invipayCommitmentsAddress) {
    return c.json(fail("NO_INVIPAY_COMMITMENTS", "INVIPAY_COMMITMENTS_ADDRESS required"), 503);
  }
  const rpc = process.env.RPC_URL;
  if (!rpc) return c.json(fail("NO_RPC", "RPC_URL required"), 503);
  const correlationId = c.req.param("correlationId");
  try {
    const r = await initiateRefundForCorrelation(paymentDb, correlationId, {
      invipayCommitmentsAddress,
      rpcUrl: rpc,
      chainId,
      refundPrivateKey
    });
    return c.json(ok(r));
  } catch (e) {
    c.var.logger.error("refund_failed", { error: e instanceof Error ? e.message : String(e) });
    return c.json(fail("REFUND_FAILED", "Refund could not be completed"), 500);
  }
});

function receiptStatus(state: string): "PAID" | "PENDING" | "FAILED" {
  if (state === "OFFRAMP_SETTLED" || state === "REFUNDED") return "PAID";
  if (state === "OFFRAMP_FAILED") return "FAILED";
  return "PENDING";
}

app.get("/receipts/:commitment", async (c) => {
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  let commitment = c.req.param("commitment");
  if (!commitment.startsWith("0x")) commitment = "0x" + commitment;
  if (!/^0x[a-fA-F0-9]{64}$/.test(commitment)) {
    return c.json(fail("INVALID_COMMITMENT", "Invalid commitment format"), 400);
  }
  const p = await paymentDb.getPaymentByCommitment(commitment);
  if (!p) return c.json(fail("NOT_FOUND", "Receipt not found"), 404);
  const receiptUrl = `${apiPublicUrl}/receipts/${commitment.slice(2)}`;
  const qrUrl = receiptUrl;
  return c.json(
    ok({
      amount: formatUnits(BigInt(p.amount_minor), cngnDecimals),
      date: p.created_at.toISOString(),
      status: receiptStatus(p.state),
      receiptUrl,
      qrUrl,
      proofAvailable: false,
      state: p.state
    })
  );
});

app.get("/receipts/:commitment/pdf", async (c) => {
  if (!paymentDb) return c.json(fail("NO_DATABASE", "DATABASE_URL required"), 503);
  let commitment = c.req.param("commitment");
  if (!commitment.startsWith("0x")) commitment = "0x" + commitment;
  if (!/^0x[a-fA-F0-9]{64}$/.test(commitment)) {
    return c.json(fail("INVALID_COMMITMENT", "Invalid commitment format"), 400);
  }
  const p = await paymentDb.getPaymentByCommitment(commitment);
  if (!p) return c.json(fail("NOT_FOUND", "Receipt not found"), 404);

  const receiptUrl = `${apiPublicUrl}/receipts/${commitment.replace(/^0x/, "")}`;
  const qrDataUrl = await QRCode.toDataURL(receiptUrl, { width: 160 });

  const chunks: Buffer[] = [];
  const doc = new PDFDocument({ margin: 50 });
  doc.on("data", (b: Buffer) => chunks.push(b));
  doc.fontSize(18).text("Invipay receipt", { underline: true });
  doc.moveDown();
  doc.fontSize(11);
  doc.text(`Status: ${receiptStatus(p.state)}`);
  doc.text(`Amount (cNGN): ${formatUnits(BigInt(p.amount_minor), cngnDecimals)}`);
  doc.text(`Date: ${p.created_at.toISOString()}`);
  doc.text(`Commitment: ${p.commitment || "—"}`);
  doc.moveDown();
  doc.text("Scan to open receipt URL:");
  doc.image(Buffer.from(qrDataUrl.replace(/^data:image\/png;base64,/, ""), "base64"), {
    fit: [160, 160]
  });
  doc.end();
  await finished(doc);

  return new Response(Buffer.concat(chunks), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="receipt-${commitment.slice(2, 10)}.pdf"`
    }
  });
});

async function bootstrap(): Promise<void> {
  assertPaymentEnv();

  try {
    const cfg = getChainConfig(chainId);
    effectiveCngn = (process.env.CNGN_ADDRESS as Hex | undefined) ?? cfg.cngnAddress;
  } catch (e) {
    rootLogger.error("chain_config_failed", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }

  const rpcUrl = process.env.RPC_URL ?? "";

  if (paymentDb) {
    await paymentDb.migrate();
    const refundCfg =
      invipayCommitmentsAddress && rpcUrl
        ? {
            invipayCommitmentsAddress,
            rpcUrl,
            chainId,
            refundPrivateKey
          }
        : null;
    startStuckPaymentCron(paymentDb, rootLogger, refundCfg);
  }

  try {
    const chain = chainId === 8453 ? base : baseSepolia;
    const client = createPublicClient({ chain, transport: http(rpcUrl || "https://sepolia.base.org") });
    cngnDecimals = await client.readContract({
      address: effectiveCngn,
      abi: erc20DecimalsAbi,
      functionName: "decimals"
    });
    rootLogger.info("cngn_decimals_loaded", { decimals: cngnDecimals, address: effectiveCngn });
  } catch (e) {
    rootLogger.warn("cngn_decimals_failed", {
      error: e instanceof Error ? e.message : String(e),
      fallback: 18
    });
    cngnDecimals = 18;
  }
}

const port = Number(process.env.PORT ?? 8787);

void bootstrap().then(() => {
  serve({ fetch: app.fetch, port });
  rootLogger.info("api_listen", { port });
});
