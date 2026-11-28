import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { SignatureError, ValidationError } from './errors.js';
import { parseWebhook } from './webhookSchema.js';
export const WEBHOOK_PATH = '/webhooks/salesforce';
/** Replay protection: a signed timestamp older or newer than this is rejected (B9). */
export const MAX_SKEW_MS = 5 * 60_000;
export const MAX_BODY_BYTES = 64 * 1024;
/** Header value: t=<ms>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
export function signBody(secret, body, timestampMs) {
    const mac = createHmac('sha256', secret).update(`${timestampMs}.${body}`).digest('hex');
    return `t=${timestampMs},v1=${mac}`;
}
export function verifySignature(secret, body, header, now) {
    const value = Array.isArray(header) ? header[0] : header;
    if (!value)
        throw new SignatureError('missing X-Signature');
    const parts = new Map(value.split(',').map((part) => {
        const i = part.indexOf('=');
        return [part.slice(0, i), part.slice(i + 1)];
    }));
    const t = Number(parts.get('t'));
    const v1 = parts.get('v1');
    if (!Number.isFinite(t) || !v1)
        throw new SignatureError('malformed X-Signature');
    if (Math.abs(now - t) > MAX_SKEW_MS)
        throw new SignatureError('timestamp outside tolerance');
    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest();
    const given = Buffer.from(v1, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new SignatureError('signature mismatch');
    }
}
/**
 * POST /webhooks/salesforce (design §2, interface A). Order (design §5):
 * signature (401), then parse and schema (400), then apply. Any other failure is 503, so
 * Salesforce retries, and dedupe makes the retry safe.
 */
export function createWebhookServer(deps) {
    return createServer(async (req, res) => {
        try {
            if (req.method !== 'POST' || req.url !== WEBHOOK_PATH) {
                send(res, 404, { error: 'not found' });
                return;
            }
            const raw = await readBody(req);
            verifySignature(deps.secret, raw, req.headers['x-signature'], deps.clock.now());
            let parsed;
            try {
                parsed = JSON.parse(raw);
            }
            catch {
                throw new ValidationError('malformed JSON');
            }
            const outcome = deps.handle(parseWebhook(parsed));
            send(res, 200, { outcome });
        }
        catch (err) {
            if (err instanceof SignatureError) {
                send(res, 401, { error: err.message });
            }
            else if (err instanceof ValidationError) {
                send(res, 400, { error: err.message });
            }
            else {
                console.error('webhook failed, Salesforce should retry:', err);
                send(res, 503, { error: 'overloaded, retry' });
            }
        }
    });
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new ValidationError('body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}
function send(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}
