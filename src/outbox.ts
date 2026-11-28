import type { Data } from './store.js';

/**
 * Adds field names to the outbox. Design §4 coalescing: at most one PENDING row per record.
 * A new edit merges into the pending row. If the worker has already claimed that row ('inflight'),
 * a new row is created, so the claimed call is never altered under the worker.
 *
 * Only portal saves call this. The inbound path never does (design §9 rule 1).
 */
export function enqueue(d: Data, portalId: string, op: 'create' | 'update', fields: string[], now: number): void {
  const pending = d.outbox.find((r) => r.portalId === portalId && r.status === 'pending');
  if (pending) {
    pending.fields = [...new Set([...pending.fields, ...fields])];
    if (op === 'create') pending.op = 'create';
    return;
  }
  d.seq += 1;
  d.outbox.push({
    id: d.seq,
    portalId,
    op,
    fields: [...new Set(fields)],
    status: 'pending',
    attempts: 0,
    nextAttemptAt: now,
    lastError: null,
    createdAt: now,
  });
}
