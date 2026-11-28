import { applyVersioned } from './apply.js';
import type { Clock } from './clock.js';
import { ALLOWED_FIELDS } from './fields.js';
import { resolveRecord, sfToPortal } from './records.js';
import type { SfClient, SfRecord } from './salesforceClient.js';
import { fsKey, type Data, type ObjectType, type Store } from './store.js';

/** Design §10: the window is the cursor minus 5 minutes, so nothing near the edge is missed. */
export const RECONCILE_MARGIN_MS = 5 * 60_000;

/**
 * Pulls every record Salesforce changed since (last reconcile − margin), and applies only the fields
 * that differ from the sf_shadow (design §7, §10). Unchanged fields are skipped, so a record-level
 * timestamp can never overwrite a newer portal edit on a field Salesforce did not change.
 *
 * beforeCall runs before each Salesforce request. The worker passes its token bucket here, so the
 * query counts against the cap (assumption A3, design §2).
 *
 * Only a completed reconcile moves sync_cursor (to the time the query started).
 * Returns the number of field versions applied.
 */
export async function reconcile(
  store: Store,
  client: SfClient,
  clock: Clock,
  objectType: ObjectType,
  beforeCall?: () => Promise<void>,
): Promise<number> {
  await beforeCall?.();
  const started = clock.now();
  const since = store.read((d) => d.syncCursor[objectType] ?? 0) - RECONCILE_MARGIN_MS;
  const records = await client.queryChangedSince(objectType, since);

  let applied = 0;
  for (const rec of records) {
    applied += store.tx((d) => applyFullRecord(d, rec, clock.now()));
  }
  store.tx((d) => {
    d.syncCursor[objectType] = Math.max(d.syncCursor[objectType] ?? 0, started);
  });
  return applied;
}

/** Reconciles both object types. */
export async function reconcileAll(store: Store, client: SfClient, clock: Clock, beforeCall?: () => Promise<void>): Promise<void> {
  await reconcile(store, client, clock, 'Customer', beforeCall);
  await reconcile(store, client, clock, 'Contact', beforeCall);
}

function applyFullRecord(d: Data, rec: SfRecord, recordedAt: number): number {
  const portalId = resolveRecord(d, rec.objectType, rec.sfId, rec.externalId ?? undefined).portalId;
  let applied = 0;
  for (const field of ALLOWED_FIELDS[rec.objectType]) {
    if (!(field in rec.fields)) continue;
    const value = sfToPortal(d, field, rec.fields[field] ?? null);
    const shadow = d.fieldState[fsKey(portalId, field)]?.sfShadow ?? null;
    if (value === shadow) continue; // unchanged since we last saw it
    applyVersioned(d, {
      portalId,
      field,
      value,
      version: { ts: rec.lastModified, src: 'sf', id: `recon:${rec.sfId}:${rec.lastModified}` },
      actor: rec.lastModifiedBy,
      recordedAt,
    });
    applied += 1;
  }
  return applied;
}
