import { timingSafeEqual } from "node:crypto";

/** Constant-time comparison for secrets (UTF-8). */
export function timingSafeEqualUtf8(provided: string, expected: string): boolean {
  try {
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
