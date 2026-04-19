import { z } from "zod";

/** Shared environment for services that talk to chain + DB. */
export const serviceEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url().optional(),
  RPC_URL: z.string().url().optional(),
  CHAIN_ID: z.coerce.number().optional(),
  COMMITMENT_REGISTRY_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
  PAYCREST_API_KEY: z.string().min(1).optional(),
  PAYCREST_WEBHOOK_SECRET: z.string().min(1).optional(),
  CNGN_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional(),
  HMAC_SECRET: z.string().min(1).optional(),
  INVIPAY_COMMITMENTS_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/).optional()
});

export type ServiceEnv = z.infer<typeof serviceEnvSchema>;

export function parseServiceEnv(env: NodeJS.ProcessEnv): ServiceEnv {
  return serviceEnvSchema.parse(env);
}
