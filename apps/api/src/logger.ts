import { randomUUID } from "node:crypto";

type LogLevel = "info" | "warn" | "error";

const REDACT_KEYS = /apiKey|API-Key|authorization|accountNumber|secret|privateKey|mnemonic/i;

function redact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (REDACT_KEYS.test(k)) {
      out[k] = "[REDACTED]";
      continue;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = redact(v as Record<string, unknown>);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function line(level: LogLevel, msg: string, fields: Record<string, unknown>): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...redact(fields)
  };
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(JSON.stringify(payload) + "\n");
}

export function createLogger(defaultFields: Record<string, unknown> = {}) {
  return {
    child(extra: Record<string, unknown>) {
      return createLogger({ ...defaultFields, ...extra });
    },
    info(msg: string, fields: Record<string, unknown> = {}) {
      line("info", msg, { ...defaultFields, ...fields });
    },
    warn(msg: string, fields: Record<string, unknown> = {}) {
      line("warn", msg, { ...defaultFields, ...fields });
    },
    error(msg: string, fields: Record<string, unknown> = {}) {
      line("error", msg, { ...defaultFields, ...fields });
    }
  };
}

export const rootLogger = createLogger();

export function newCorrelationId(): string {
  return randomUUID();
}
