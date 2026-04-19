import type { PaymentDb } from "./db.js";
import type { createLogger } from "./logger.js";
import { initiateRefundForCorrelation } from "./payments.js";
import type { Hex } from "viem";

export type RefundCronConfig = {
  invipayCommitmentsAddress: Hex;
  rpcUrl: string;
  chainId: number;
  refundPrivateKey?: Hex;
};

export function startStuckPaymentCron(
  db: PaymentDb,
  logger: ReturnType<typeof createLogger>,
  refundCfg: RefundCronConfig | null,
  intervalMs = 60_000
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    void (async () => {
      try {
        const stuck = await db.listStuck(10);
        for (const p of stuck) {
          await db.insertDeadLetter(
            p.correlation_id,
            p.state,
            "Stuck payment detected by cron (>10m in pending state)"
          );
          logger.warn("stuck_payment_alert", {
            correlationId: p.correlation_id,
            state: p.state,
            updatedAt: p.updated_at.toISOString()
          });
        }

        if (refundCfg) {
          const failedOld = await db.listFailedForRefund(30);
          for (const p of failedOld) {
            try {
              const r = await initiateRefundForCorrelation(db, p.correlation_id, {
                invipayCommitmentsAddress: refundCfg.invipayCommitmentsAddress,
                rpcUrl: refundCfg.rpcUrl,
                chainId: refundCfg.chainId,
                refundPrivateKey: refundCfg.refundPrivateKey
              });
              logger.info("auto_refund_attempt", {
                correlationId: p.correlation_id,
                manualRequired: r.manualRequired,
                chainTx: r.chainTx
              });
            } catch (e) {
              logger.warn("auto_refund_skipped", {
                correlationId: p.correlation_id,
                error: e instanceof Error ? e.message : String(e)
              });
            }
          }
        }
      } catch (e) {
        logger.error("stuck_payment_cron_failed", {
          error: e instanceof Error ? e.message : String(e)
        });
      }
    })();
  }, intervalMs);
}
