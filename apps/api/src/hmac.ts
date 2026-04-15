import { createHmac, timingSafeEqual } from "node:crypto";

export function signInstruction(correlationId: string, secret: string): string {
  return createHmac("sha256", secret).update(correlationId, "utf8").digest("hex");
}

export function verifyInstruction(correlationId: string, hmacHex: string, secret: string): boolean {
  const expected = signInstruction(correlationId, secret);
  try {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(hmacHex.trim(), "hex");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
