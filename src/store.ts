import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export type ObjectType = 'Customer' | 'Contact';
export type VersionSrc = 'sf' | 'portal';
export type EventOutcome = 'applied' | 'duplicate' | 'echo' | 'stale';
/** pending: waiting to be sent. inflight: claimed by the worker, call not yet confirmed. */
export type OutboxStatus = 'pending' | 'inflight' | 'done' | 'failed';

/** design §4 record_map */
export interface RecordMapRow {
  portalId: string;
  objectType: ObjectType;
  sfId: string | null; // null until Salesforce confirms the create
  flagged: string | null; // last Salesforce rejection, shown on the record (B10)
}

/** design §4 field_state: one row per record per field, holds the current value */
export interface FieldStateRow {
  portalId: string;
  field: string;
  value: string | null;
  versionTs: number; // ms. occurredAt (Salesforce) or commit time (portal)
  versionSrc: VersionSrc;
  versionId: string; // eventId or portal edit id (tie-break)
  actor: string;
  sfShadow: string | null; // last value known to be in Salesforce (portal representation)
  sfShadowTs: number | null;
}

/** design §4 field_history: append-only, never updated or deleted */
export interface HistoryRow {
  id: number;
  portalId: string;
  field: string;
  value: string | null;
  versionTs: number;
  versionSrc: VersionSrc;
  versionId: string;
  actor: string;
  becameCurrent: boolean;
  recordedAt: number;
}

/** design §4 processed_events: dedupe and raw log */
export interface ProcessedEventRow {
  eventId: string;
  receivedAt: number;
  outcome: EventOutcome | null;
  payload: unknown;
}

/** design §4 outbox: pending calls to Salesforce, survives restarts */
export interface OutboxRow {
  id: number;
  portalId: string;
  op: 'create' | 'update';
  fields: string[];
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
}

export interface Data {
  seq: number;
  recordMap: Record<string, RecordMapRow>;
  fieldState: Record<string, FieldStateRow>; // key: portalId|field
  fieldHistory: HistoryRow[];
  processedEvents: Record<string, ProcessedEventRow>;
  outbox: OutboxRow[];
  /** Only reconciliation moves this (design §10, fixed): the start time of the last successful reconcile, per object type. */
  syncCursor: Partial<Record<ObjectType, number>>;
  /** What our last call sent per field (portal representation). The echo check reads it (design §9, amended). */
  pushed: Record<string, { value: string | null; ts: number }>;
  /** Last portal version time issued. Keeps portal versions strictly increasing (later commit wins, A4). */
  lastPortalTs: number;
}

export function fsKey(portalId: string, field: string): string {
  return `${portalId}|${field}`;
}

function emptyData(): Data {
  return {
    seq: 0,
    recordMap: {},
    fieldState: {},
    fieldHistory: [],
    processedEvents: {},
    outbox: [],
    syncCursor: {},
    pushed: {},
    lastPortalTs: 0,
  };
}

/**
 * Stand-in for the Postgres tables in design §4.
 *
 * tx() runs one unit of work atomically: the function is synchronous, so no other
 * code runs in the middle of it, and on error the state rolls back. On success the
 * whole state is written to disk (write temp file, then rename), so a restart reloads
 * everything that committed.
 *
 * In Postgres this becomes BEGIN / COMMIT, SELECT ... FOR UPDATE and SKIP LOCKED. See sql/schema.sql.
 */
export class Store {
  private data: Data;

  constructor(private readonly file: string | null = null) {
    this.data = file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Data) : emptyData();
  }

  /** work must be synchronous. Do not await inside it. */
  tx<T>(work: (d: Data) => T): T {
    const before = structuredClone(this.data);
    try {
      const result = work(this.data);
      this.persist();
      return result;
    } catch (err) {
      this.data = before;
      throw err;
    }
  }

  /** Read-only view. Callers must copy anything they keep. */
  read<T>(query: (d: Data) => T): T {
    return query(this.data);
  }

  private persist(): void {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.file);
  }
}
