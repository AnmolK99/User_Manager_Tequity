/**
 * Time source. Production uses the system clock. Every rule that depends on time
 * (version ordering, backoff, circuit breaker, token bucket) reads time through this interface.
 */
export interface Clock {
  now(): number; // epoch milliseconds
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
