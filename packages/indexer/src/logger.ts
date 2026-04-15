type LogLevel = "info" | "warn" | "error";

function line(level: LogLevel, msg: string, fields: Record<string, unknown>): void {
  const payload = { ts: new Date().toISOString(), level, msg, ...fields };
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(JSON.stringify(payload) + "\n");
}

export const indexerLogger = {
  info(msg: string, fields: Record<string, unknown> = {}) {
    line("info", msg, fields);
  },
  warn(msg: string, fields: Record<string, unknown> = {}) {
    line("warn", msg, fields);
  },
  error(msg: string, fields: Record<string, unknown> = {}) {
    line("error", msg, fields);
  }
};
