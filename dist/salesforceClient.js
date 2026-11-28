/** Timeout, network error, 5xx: the call may or may not have happened. Retry with backoff. */
export class SfUnreachable extends Error {
    constructor(message) {
        super(message);
        this.name = 'SfUnreachable';
    }
}
/** 429 / 503 with Retry-After. Slow down. Not counted as a failure. A missing Retry-After means 1 s (design §6). */
export class SfRateLimited extends Error {
    retryAfterMs;
    constructor(retryAfterMs = 1000) {
        super('rate limited (429)');
        this.retryAfterMs = retryAfterMs;
        this.name = 'SfRateLimited';
    }
}
/** 4xx validation error. Salesforce answered and refused. Do not retry. */
export class SfRejected extends Error {
    constructor(message) {
        super(message);
        this.name = 'SfRejected';
    }
}
export function isSfError(err) {
    return err instanceof SfUnreachable || err instanceof SfRateLimited || err instanceof SfRejected;
}
