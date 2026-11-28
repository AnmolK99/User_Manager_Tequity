import { ValidationError } from './errors.js';
import { isObjectType, validateFields } from './fields.js';
import type { ObjectType } from './store.js';

export interface WebhookEvent {
  eventId: string;
  recordId: string;
  objectType: ObjectType;
  occurredAt: string; // ISO time from Salesforce. The version clock for webhooks (design §7).
  changedBy: string;
  changedFields: Record<string, string | null>; // changed fields only (assumption A2)
  portalId?: string; // our External ID on the Salesforce record, if set (design §2, B6)
}

/** Design §5 step 1, the schema part. Throws ValidationError (400). */
export function parseWebhook(body: unknown): WebhookEvent {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('body must be a JSON object');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.eventId !== 'string' || b.eventId === '') throw new ValidationError('eventId is required');
  if (typeof b.recordId !== 'string' || b.recordId === '') throw new ValidationError('recordId is required');
  if (!isObjectType(b.objectType)) throw new ValidationError('objectType must be Customer or Contact');
  if (typeof b.occurredAt !== 'string' || !Number.isFinite(Date.parse(b.occurredAt))) {
    throw new ValidationError('occurredAt must be an ISO time');
  }
  if (typeof b.changedBy !== 'string' || b.changedBy === '') throw new ValidationError('changedBy is required');
  if (b.portalId !== undefined && typeof b.portalId !== 'string') {
    throw new ValidationError('portalId must be a string');
  }
  return {
    eventId: b.eventId,
    recordId: b.recordId,
    objectType: b.objectType,
    occurredAt: b.occurredAt,
    changedBy: b.changedBy,
    changedFields: validateFields(b.objectType, b.changedFields),
    ...(b.portalId !== undefined ? { portalId: b.portalId } : {}),
  };
}
