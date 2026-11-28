import { randomUUID } from 'node:crypto';
import { ValidationError } from './errors.js';
import { LOOKUP_FIELD } from './fields.js';
import type { Data, ObjectType, RecordMapRow } from './store.js';

/**
 * Linear scan. Fine for the demo. In Postgres this is an index on record_map(sf_id).
 */
export function findBySfId(d: Data, sfId: string): RecordMapRow | undefined {
  return Object.values(d.recordMap).find((r) => r.sfId === sfId);
}

/**
 * A portal edit names its record by portal id. The brief's sample uses a Salesforce-style id,
 * so a Salesforce id is accepted too.
 */
export function findRecord(d: Data, id: string): RecordMapRow | undefined {
  return d.recordMap[id] ?? findBySfId(d, id);
}

/**
 * Finds the portal record for a Salesforce record (design §5 step 3).
 * 1. Match on sf_id.
 * 2. Else, if portalId is given and known, attach sf_id to that row. This is the echo of our own create,
 *    which can arrive before the create's API response is stored.
 * 3. Else, create a new record_map row (a record created in Salesforce).
 * An unknown portalId is treated as no portalId: a new row is created.
 */
export function resolveRecord(
  d: Data,
  objectType: ObjectType,
  sfId: string,
  portalId: string | undefined,
): RecordMapRow {
  const bySf = findBySfId(d, sfId);
  if (bySf) {
    if (bySf.objectType !== objectType) throw new ValidationError('objectType does not match the record');
    return bySf;
  }
  if (portalId && d.recordMap[portalId]) {
    const row = d.recordMap[portalId];
    if (row.objectType !== objectType) throw new ValidationError('objectType does not match the record');
    if (row.sfId !== null && row.sfId !== sfId) {
      throw new ValidationError('portalId is already linked to a different Salesforce record');
    }
    row.sfId = sfId;
    return row;
  }
  const fresh = randomUUID();
  const row: RecordMapRow = { portalId: fresh, objectType, sfId, flagged: null };
  d.recordMap[fresh] = row;
  return row;
}

export type ToSalesforce = { value: string | null } | { waitFor: string };

/**
 * Portal value -> Salesforce value.
 * A customer lookup whose customer has no Salesforce id yet returns waitFor (design §6 step 5).
 */
export function portalToSf(d: Data, field: string, value: string | null): ToSalesforce {
  if (field !== LOOKUP_FIELD || value === null) return { value };
  const target = d.recordMap[value];
  if (!target) throw new ValidationError(`unknown customer ${value}`);
  if (target.sfId === null) return { waitFor: value };
  return { value: target.sfId };
}

/**
 * Salesforce value -> portal value. An unknown lookup target is kept as the raw Salesforce id.
 * That is a known gap (see README).
 */
export function sfToPortal(d: Data, field: string, value: string | null): string | null {
  if (field !== LOOKUP_FIELD || value === null) return value;
  const target = findBySfId(d, value);
  return target ? target.portalId : value;
}
