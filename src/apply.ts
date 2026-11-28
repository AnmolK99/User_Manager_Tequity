import { fsKey, type Data } from './store.js';
import { compareVersion, type Version } from './versioning.js';

export interface ApplyInput {
  portalId: string;
  field: string;
  value: string | null;
  version: Version;
  actor: string;
  recordedAt: number;
}

/**
 * Writes one field version. Design §5 step 5, §6 step 2, §7.
 * 1. Always appends a field_history row (never skipped, never updated).
 * 2. Replaces the current value only if this version is newer. The row is then marked became_current.
 * 3. For a Salesforce version, moves the sf_shadow forward.
 * Returns true if this version became current.
 */
export function applyVersioned(d: Data, input: ApplyInput): boolean {
  const { portalId, field, value, version, actor, recordedAt } = input;
  const key = fsKey(portalId, field);
  const cur = d.fieldState[key];
  const wins =
    !cur || compareVersion(version, { ts: cur.versionTs, src: cur.versionSrc, id: cur.versionId }) > 0;

  d.seq += 1;
  d.fieldHistory.push({
    id: d.seq,
    portalId,
    field,
    value,
    versionTs: version.ts,
    versionSrc: version.src,
    versionId: version.id,
    actor,
    becameCurrent: wins,
    recordedAt,
  });

  if (wins) {
    d.fieldState[key] = {
      portalId,
      field,
      value,
      versionTs: version.ts,
      versionSrc: version.src,
      versionId: version.id,
      actor,
      sfShadow: cur?.sfShadow ?? null,
      sfShadowTs: cur?.sfShadowTs ?? null,
    };
  }
  if (version.src === 'sf') noteSfValue(d, portalId, field, value, version.ts);
  return wins;
}

/**
 * Records the last value known to be in Salesforce (design §4 sf_shadow).
 * Moves forward only. Used by:
 *  - the full-record / reconciliation diff (design §7, §10),
 *  - the echo path (a Salesforce echo confirms what Salesforce holds),
 *  - a successful outbound call (we now know what Salesforce holds).
 */
export function noteSfValue(d: Data, portalId: string, field: string, value: string | null, ts: number): void {
  const row = d.fieldState[fsKey(portalId, field)];
  if (!row) return;
  if (row.sfShadowTs === null || ts >= row.sfShadowTs) {
    row.sfShadow = value;
    row.sfShadowTs = ts;
  }
}
