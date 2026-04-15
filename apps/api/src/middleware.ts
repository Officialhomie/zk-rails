import type { MiddlewareHandler } from "hono";
import { newCorrelationId, createLogger } from "./logger.js";

export type ApiVariables = {
  requestId: string;
  logger: ReturnType<typeof createLogger>;
};

export const requestMiddleware: MiddlewareHandler<{ Variables: ApiVariables }> = async (c, next) => {
  const requestId = c.req.header("x-correlation-id") ?? c.req.header("X-Correlation-Id") ?? newCorrelationId();
  const logger = createLogger({ correlationId: requestId });
  c.set("requestId", requestId);
  c.set("logger", logger);
  c.header("x-correlation-id", requestId);
  const t0 = Date.now();
  await next();
  const duration_ms = Date.now() - t0;
  logger.info("http_request", {
    method: c.req.method,
    path: c.req.path,
    status: c.res.status,
    duration_ms
  });
};
