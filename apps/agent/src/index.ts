import { parseServiceEnv } from "@invipay/shared";

const env = parseServiceEnv(process.env);

/**
 * Bounded automation: reconciliation, receipt prompts, credit attestation jobs.
 * Use separate keys with spend limits; never custody user seed phrases (see `skills/invipay-protocol`).
 */
console.log(`invipay agent idle (env=${env.NODE_ENV}). Connect queue + API in Phase 5.`);
