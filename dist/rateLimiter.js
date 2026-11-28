const RECOVERY_INTERVAL_MS = 10_000;
const RECOVERY_STEP_RPS = 5;
/**
 * Token bucket with an adaptive rate (design §6).
 *  - Every call to Salesforce takes one token, retries included, so the cap covers retries.
 *  - A 429 or 503 halves the rate (floor 1 rps).
 *  - Then, every 10 s of success, the rate rises by 5 rps, up to maxRps.
 * The worker is the only holder of this bucket, so the cap is enforced in one place.
 */
export class TokenBucket {
    maxRps;
    clock;
    tokens = 1;
    currentRate;
    lastRefill;
    lastChange;
    constructor(maxRps, clock) {
        this.maxRps = maxRps;
        this.clock = clock;
        if (!(maxRps > 0 && maxRps <= 100))
            throw new Error(`maxRps must be > 0 and <= 100, got ${maxRps}`);
        this.currentRate = maxRps;
        this.lastRefill = clock.now();
        this.lastChange = clock.now();
    }
    get rate() {
        return this.currentRate;
    }
    /** Waits until one token is free, then takes it. */
    async take() {
        for (;;) {
            this.refill();
            if (this.tokens >= 1) {
                this.tokens -= 1;
                return;
            }
            const waitMs = Math.ceil(((1 - this.tokens) / this.currentRate) * 1000);
            await this.clock.sleep(waitMs);
        }
    }
    slowDown() {
        this.currentRate = Math.max(1, this.currentRate / 2);
        this.lastChange = this.clock.now();
    }
    onSuccess() {
        const now = this.clock.now();
        if (this.currentRate < this.maxRps && now - this.lastChange >= RECOVERY_INTERVAL_MS) {
            this.currentRate = Math.min(this.maxRps, this.currentRate + RECOVERY_STEP_RPS);
            this.lastChange = now;
        }
    }
    refill() {
        const now = this.clock.now();
        // Capacity 1: no burst. A larger bucket lets a sliding one-second window exceed the cap
        // (capacity + rate calls in 1 s), which breaks "the code must enforce the cap it is given".
        const capacity = 1;
        this.tokens = Math.min(capacity, this.tokens + ((now - this.lastRefill) / 1000) * this.currentRate);
        this.lastRefill = now;
    }
}
