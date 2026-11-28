export const HARD_CAP_RPS = 100;
export function loadConfig(env = process.env) {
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
