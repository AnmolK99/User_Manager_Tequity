import { randomUUID } from 'node:crypto';
import { applyVersioned } from './apply.js';
import type { Clock } from './clock.js';
import { NotFoundError, ValidationError } from './errors.js';
import { isObjectType, LOOKUP_FIELD, validateFields } from './fields.js';
import { findRecord } from './records.js';
import { enqueue } from './outbox.js';
import type { Data, Store } from './store.js';

export interface Session {
  userId: string; // the authenticated user. This is the only source of the actor.
}

/**
 * Body of a portal edit. There is deliberately no editedBy field: the actor comes from the session
 * (design §2 interface C). Any editedBy sent by a client is never read.
 */
export interface PortalSaveBody {
  objectType?: unknown;
  changedFields: unknown;
}

/**
 * Design §6, portal save. One transaction:
 *  version_ts = Postgres now() at commit (here: the clock, read once at the start of the tx),
 *  actor = session user, every field recorded in history, outbox row upserted.
 * onCommit is the NOTIFY hook that wakes the worker.
 */
export function savePortalEdit(
  store: Store,
  clock: Clock,
  session: Session,
  recordId: string,
  body: PortalSaveBody,
  onCommit?: () => void,
): string {
  const editId = randomUUID();
  store.tx((d) => {
    const rec = findRecord(d, recordId);
    if (!rec) throw new NotFoundError(`no record ${recordId}`);
    if (body.objectType !== undefined && body.objectType !== rec.objectType) {
      throw new ValidationError('objectType does not match the record');
    }
    const fields = validateFields(rec.objectType, body.changedFields);
    const now = nextPortalTs(d, clock.now());
    writePortalFields(d, rec.portalId, fields, now, editId, session.userId);
    enqueue(d, rec.portalId, rec.sfId ? 'update' : 'create', Object.keys(fields), now);
  });
  onCommit?.();
  return editId;
}

/** Portal create (design §3 step 6). The portal id is also the External ID we send to Salesforce (B6). */
export function createPortalRecord(
  store: Store,
  clock: Clock,
  session: Session,
  objectType: unknown,
  changedFields: unknown,
  onCommit?: () => void,
): string {
  if (!isObjectType(objectType)) throw new ValidationError('objectType must be Customer or Contact');
  const fields = validateFields(objectType, changedFields);
  const portalId = randomUUID();
  const editId = randomUUID();
  store.tx((d) => {
    const now = nextPortalTs(d, clock.now());
    d.recordMap[portalId] = { portalId, objectType, sfId: null, flagged: null };
    writePortalFields(d, portalId, fields, now, editId, session.userId);
    enqueue(d, portalId, 'create', Object.keys(fields), now);
  });
  onCommit?.();
  return portalId;
}

/**
 * Portal version times strictly increase. Two saves in the same millisecond keep their commit order,
 * so the later save wins (A4). Without this, the tie would fall to a random edit UUID.
 * Postgres gets the same effect from microsecond now().
 */
function nextPortalTs(d: Data, now: number): number {
  const ts = Math.max(now, d.lastPortalTs + 1);
  d.lastPortalTs = ts;
  return ts;
}

function writePortalFields(
  d: Data,
  portalId: string,
  fields: Record<string, string | null>,
  now: number,
  editId: string,
  actor: string,
): void {
  for (const [field, value] of Object.entries(fields)) {
    if (field === LOOKUP_FIELD && value !== null) {
      const target = d.recordMap[value];
      if (!target || target.objectType !== 'Customer') {
        throw new ValidationError('customer must be an existing Customer');
      }
    }
    applyVersioned(d, {
      portalId,
      field,
      value,
      version: { ts: now, src: 'portal', id: editId },
      actor,
      recordedAt: now,
    });
  }
}
