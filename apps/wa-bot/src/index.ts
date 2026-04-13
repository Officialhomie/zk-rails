import { parseServiceEnv } from "@commitrail/shared";

const env = parseServiceEnv(process.env);

/**
 * WhatsApp Business API adapter (stub).
 * Wire Meta webhooks + message templates in Phase 3; keep this process stateless.
 */
console.log(`wa-bot ready (env=${env.NODE_ENV}). Configure WHATSAPP_* secrets to go live.`);
