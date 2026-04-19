import { randomUUID } from "node:crypto";
import { encodeFunctionData, getAddress, http, type Hex } from "viem";
import { createWalletClient, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import type { BankDetails } from "@invipay/shared";
import type { OfframpRouter } from "@invipay/offramp";
import { computePaymentCommitment } from "./commitment.js";
import {
  computeIdempotencyHash,
  type PaymentDb
} from "./db.js";
import { signInstruction } from "./hmac.js";
import { invipayCommitmentsAbi } from "./invipayCommitmentsAbi.js";
import { transitionPayment, InvalidTransitionError } from "./state-machine.js";

export type InitiatePaymentInput = {
  payerWallet: `0x${string}`;
  recipientWallet: `0x${string}`;
  bankDetails: BankDetails;
  amountMinor: bigint;
  memo?: string;
  idempotencyKeyHeader?: string;
};

export type InitiatePaymentResult = {
  correlationId: string;
  quote: {
    providerId: string;
    quoteId: string;
    rateNgnPerToken: string;
    feeMinor: bigint;
    etaSeconds: number;
  };
  onchainInstruction: { to: `0x${string}`; data: Hex };
  hmac: string;
  commitment: Hex;
  timestampSec: bigint;
  idempotent?: boolean;
};

function buildInitiateResponseJson(out: InitiatePaymentResult): Record<string, unknown> {
  return {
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
    timestampSec: out.timestampSec.toString()
  };
}

export async function initiatePayment(
  db: PaymentDb,
  router: OfframpRouter,
  invipayCommitmentsAddress: `0x${string}`,
  offrampTarget: `0x${string}`,
  hmacSecret: string,
  input: InitiatePaymentInput
): Promise<InitiatePaymentResult> {
  const idemHash = computeIdempotencyHash({
    idempotencyKeyHeader: input.idempotencyKeyHeader,
    payerWallet: input.payerWallet,
    amountMinor: input.amountMinor.toString(),
    bankCode: input.bankDetails.bankCode,
    accountNumber: input.bankDetails.accountNumber
  });

  return db.withIdempotencyLock(idemHash, async () => {
    const cached = await db.findIdempotentRecent(idemHash, 5);
    if (cached?.clientResponse && typeof cached.clientResponse === "object") {
      const j = cached.clientResponse as Record<string, unknown>;
      return {
        correlationId: String(j.correlationId),
        quote: {
          providerId: String((j.quote as Record<string, unknown>).providerId),
          quoteId: String((j.quote as Record<string, unknown>).quoteId),
          rateNgnPerToken: String((j.quote as Record<string, unknown>).rateNgnPerToken),
          feeMinor: BigInt(String((j.quote as Record<string, unknown>).feeMinor)),
          etaSeconds: Number((j.quote as Record<string, unknown>).etaSeconds)
        },
        onchainInstruction: j.onchainInstruction as InitiatePaymentResult["onchainInstruction"],
        hmac: signInstruction(String(j.correlationId), hmacSecret),
        commitment: j.commitment as Hex,
        timestampSec: BigInt(String(j.timestampSec)),
        idempotent: true
      };
    }

    const correlationId = randomUUID();
    const quote = await router.quote({
      amountMinor: input.amountMinor,
      bankDetails: input.bankDetails
    });
    const timestampSec = BigInt(Math.floor(Date.now() / 1000));
    const commitment = await computePaymentCommitment({
      payerWallet: input.payerWallet,
      bankCode: input.bankDetails.bankCode,
      accountNumber: input.bankDetails.accountNumber,
      amountMinor: input.amountMinor,
      timestampSec,
      correlationId
    });

    try {
      await db.insertPayment({
        correlationId,
        payerWallet: input.payerWallet,
        recipientBank: input.bankDetails,
        amountMinor: input.amountMinor,
        memo: input.memo ?? null,
        commitment,
        state: "QUOTED",
        idempotencyHash: idemHash
      });
    } catch (e: unknown) {
      const err = e as { code?: string };
      if (err.code === "23505") {
        throw new Error("DUPLICATE_COMMITMENT");
      }
      throw e;
    }

    const data = encodeFunctionData({
      abi: invipayCommitmentsAbi,
      functionName: "recordPayment",
      args: [input.recipientWallet, input.amountMinor, commitment as Hex, offrampTarget]
    });

    const hmac = signInstruction(correlationId, hmacSecret);
    await transitionPayment(db, correlationId, "ONCHAIN_PENDING", "Instruction issued to payer");

    const out: InitiatePaymentResult = {
      correlationId,
      quote: {
        providerId: quote.providerId,
        quoteId: quote.quoteId,
        rateNgnPerToken: quote.rateNgnPerToken,
        feeMinor: quote.feeMinor,
        etaSeconds: quote.etaSeconds
      },
      onchainInstruction: { to: invipayCommitmentsAddress, data },
      hmac,
      commitment,
      timestampSec
    };
    await db.saveClientResponseJson(correlationId, buildInitiateResponseJson(out));
    return out;
  });
}

export async function confirmOnchain(db: PaymentDb, commitment: string, leafIndex: bigint) {
  const row = await db.getPaymentByCommitment(commitment);
  if (!row) throw new Error("Payment not found for commitment");
  return transitionPayment(db, row.correlation_id, "ONCHAIN_CONFIRMED", "PaymentRecorded event indexed", {
    leaf_index: leafIndex
  });
}

export async function initiateOfframp(db: PaymentDb, router: OfframpRouter, correlationId: string) {
  const row = await db.getPayment(correlationId);
  if (!row) throw new Error("Payment not found");

  if (
    row.state === "OFFRAMP_PENDING" &&
    row.offramp_id &&
    row.offramp_id !== "__PENDING__" &&
    row.receive_address
  ) {
    return {
      initiationId: row.offramp_id,
      providerId: row.offramp_provider ?? "unknown",
      receiveAddress: row.receive_address,
      duplicate: true as const
    };
  }

  const claimed = await db.claimOfframpInit(correlationId);
  if (!claimed) {
    if (row.state === "OFFRAMP_PENDING") {
      throw new Error("Offramp initiation already in progress");
    }
    throw new Error("Payment not ready for offramp");
  }

  try {
    const quote = await router.quote({
      amountMinor: BigInt(row.amount_minor),
      bankDetails: row.recipient_bank
    });
    const fullQuote = {
      ...quote,
      amountMinor: BigInt(row.amount_minor),
      bankDetails: row.recipient_bank,
      refundAddress: row.payer_wallet as `0x${string}`
    };
    const receipt = await router.initiate(fullQuote, correlationId);
    await db.finalizeOfframpInit(
      correlationId,
      receipt.initiationId,
      receipt.providerId,
      receipt.receiveAddress
    );
    return { ...receipt, duplicate: false as const };
  } catch (e) {
    await db.rollbackOfframpClaim(correlationId);
    throw e;
  }
}

function webhookDedupId(
  result: { initiationId: string; newStatus: { state: string }; correlationId?: string }
): string {
  return `${result.initiationId}:${result.correlationId ?? ""}:${result.newStatus.state}`;
}

export async function handleWebhook(
  db: PaymentDb,
  router: OfframpRouter,
  rawBody: string,
  signature: string | undefined
) {
  const result = await router.dispatchWebhook(rawBody, signature);
  if (!result) return { ok: false as const, error: "invalid webhook" };

  const wid = webhookDedupId(result);
  const inserted = await db.tryInsertProcessedWebhook(wid);
  if (!inserted) return { ok: true as const, duplicate: true as const };

  try {
    return await applyWebhookResult(db, result, rawBody);
  } catch (e) {
    if (e instanceof InvalidTransitionError) {
      return { ok: true as const, duplicate: true as const };
    }
    await db.deleteProcessedWebhook(wid);
    throw e;
  }
}

type WebhookApplyInput = {
  initiationId: string;
  newStatus: { state: string; failureReason?: string };
  correlationId?: string;
};

export async function applyWebhookResult(
  db: PaymentDb,
  result: WebhookApplyInput,
  rawBodyForDefer?: string
) {
  const pay =
    (result.correlationId ? await db.getPayment(result.correlationId) : null) ??
    (await db.getPaymentByOfframpId(result.initiationId));
  if (!pay) return { ok: false as const, error: "payment not found" };

  const st = result.newStatus.state;
  if (st === "settled") {
    if (!pay.leaf_index) {
      if (rawBodyForDefer) {
        await db.insertDeferredWebhook(
          pay.correlation_id,
          JSON.stringify({
            initiationId: result.initiationId,
            correlationId: result.correlationId,
            newStatus: result.newStatus
          })
        );
      }
      return { ok: true as const, deferred: true as const };
    }
    await transitionPayment(db, pay.correlation_id, "OFFRAMP_SETTLED", "Offramp settled");
  } else if (st === "failed") {
    const fr = result.newStatus.failureReason ?? "failed";
    await transitionPayment(db, pay.correlation_id, "OFFRAMP_FAILED", fr, { failure_reason: fr });
  } else if (st === "refunded") {
    await transitionPayment(db, pay.correlation_id, "REFUNDED", "Offramp refunded");
  }
  return { ok: true as const };
}

/** After on-chain confirmation (leaf_index set), apply any Paycrest events that arrived early. */
export async function flushDeferredWebhooks(db: PaymentDb, correlationId: string): Promise<number> {
  const pay = await db.getPayment(correlationId);
  if (!pay?.leaf_index) return 0;
  const rows = await db.listDeferredWebhooks(correlationId);
  let n = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as WebhookApplyInput;
      await applyWebhookResult(db, parsed);
      await db.markDeferredWebhookApplied(row.id);
      n++;
    } catch (e) {
      if (e instanceof InvalidTransitionError) {
        await db.markDeferredWebhookApplied(row.id);
        n++;
      }
    }
  }
  return n;
}

export async function initiateRefundForCorrelation(
  db: PaymentDb,
  correlationId: string,
  input: {
    invipayCommitmentsAddress: Hex;
    rpcUrl: string;
    chainId: number;
    refundPrivateKey?: Hex;
  }
): Promise<{ chainTx?: Hex; manualRequired: boolean; reason?: string }> {
  const pay = await db.getPayment(correlationId);
  if (!pay) throw new Error("Payment not found");
  if (pay.state !== "OFFRAMP_FAILED") {
    throw new Error("Refund only allowed from OFFRAMP_FAILED");
  }
  if (!pay.leaf_index) throw new Error("Cannot refund without leaf_index (on-chain payment unknown)");

  await transitionPayment(db, correlationId, "REFUND_PENDING", "Refund initiated after offramp failure");

  const pk = input.refundPrivateKey;
  if (!pk) {
    return {
      manualRequired: true,
      reason: "REFUND_PRIVATE_KEY not configured — transition to REFUND_PENDING only; cancel on-chain manually."
    };
  }

  const acct = privateKeyToAccount(pk);
  if (getAddress(acct.address) !== getAddress(pay.payer_wallet as `0x${string}`)) {
    return {
      manualRequired: true,
      reason: "REFUND_PRIVATE_KEY does not match payer_wallet; use cast cancelPayment or configure the payer key."
    };
  }

  const chain = input.chainId === 8453 ? base : baseSepolia;
  const wallet = createWalletClient({
    account: acct,
    chain,
    transport: http(input.rpcUrl)
  }).extend(publicActions);

  const hash = await wallet.writeContract({
    chain,
    address: input.invipayCommitmentsAddress,
    abi: invipayCommitmentsAbi,
    functionName: "cancelPayment",
    args: [BigInt(pay.leaf_index)]
  });

  await transitionPayment(db, correlationId, "REFUNDED", "cancelPayment executed — cNGN returned to payer");
  return { chainTx: hash, manualRequired: false };
}

export async function getPaymentDetail(db: PaymentDb, correlationId: string) {
  const p = await db.getPayment(correlationId);
  if (!p) return null;
  const transitions = await db.getTransitions(correlationId);
  return { payment: p, transitions };
}
