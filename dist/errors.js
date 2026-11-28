/** Bad input from a webhook or a portal save. Maps to HTTP 400. */
export class ValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ValidationError';
    }
}
/** A referenced record does not exist. Maps to HTTP 404 in the portal. */
export class NotFoundError extends Error {
    constructor(message) {
        super(message);
        this.name = 'NotFoundError';
    }
}
/** Webhook signature missing, malformed, stale or wrong. Maps to HTTP 401. */
export class SignatureError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SignatureError';
    }
}
