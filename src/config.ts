export interface Config {
  /** Calls per second we send to Salesforce. Hard cap 100 (brief). Production default 80 (design §1). */
  maxRps: number;
  /** Manual kill-switch (design §6). Overrides the circuit breaker. */
  sendEnabled: boolean;
  /** Shared HMAC secret for webhook signatures (design B9). */
  webhookSecret: string;
  /** The Salesforce integration user our own API calls run as (design B5). */
  integrationUser: string;
  /** JSON file that stands in for Postgres. null = in memory only. */
  dataFile: string | null;
}

export const HARD_CAP_RPS = 100;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const maxRps = Number(env.SF_MAX_RPS ?? 80);
  if (!Number.isFinite(maxRps) || maxRps <= 0 || maxRps > HARD_CAP_RPS) {
    throw new Error(`SF_MAX_RPS must be > 0 and <= ${HARD_CAP_RPS}, got "${env.SF_MAX_RPS}"`);
  }
  return {
    maxRps,
    sendEnabled: (env.SF_SEND_ENABLED ?? 'true') !== 'false',
    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-secret-change-me',
    integrationUser: env.INTEGRATION_USER ?? 'portal.integration@tequity.example',
    dataFile: env.DATA_FILE ?? null,
  };
}
