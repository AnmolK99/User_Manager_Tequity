import type { ObjectType } from './store.js';

/** Timeout, network error, 5xx: the call may or may not have happened. Retry with backoff. */
export class SfUnreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SfUnreachable';
  }
}

/** 429 / 503 with Retry-After. Slow down. Not counted as a failure. A missing Retry-After means 1 s (design §6). */
export class SfRateLimited extends Error {
  constructor(public readonly retryAfterMs = 1000) {
    super('rate limited (429)');
    this.name = 'SfRateLimited';
  }
}

/** 4xx validation error. Salesforce answered and refused. Do not retry. */
export class SfRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SfRejected';
  }
}

export function isSfError(err: unknown): boolean {
  return err instanceof SfUnreachable || err instanceof SfRateLimited || err instanceof SfRejected;
}

/** A Salesforce record as the client sees it. Lookup values are Salesforce ids. */
export interface SfRecord {
  sfId: string;
  objectType: ObjectType;
  externalId: string | null; // our portal id, stored in the External ID field (B6)
  fields: Record<string, string | null>;
  lastModified: number; // ms (LastModifiedDate)
  lastModifiedBy: string;
}

/** Design §2, interface B. Our side is the client. */
export interface SfClient {
  /** Upsert by externalId, so a retry is safe (B6). */
  create(objectType: ObjectType, fields: Record<string, string | null>, externalId: string): Promise<{ sfId: string }>;
  update(objectType: ObjectType, sfId: string, fields: Record<string, string | null>): Promise<void>;
  /** For reconciliation only (assumption A3). */
  queryChangedSince(objectType: ObjectType, sinceMs: number): Promise<SfRecord[]>;
}
