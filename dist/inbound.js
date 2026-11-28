import { applyVersioned, noteSfValue } from './apply.js';
import { resolveRecord, sfToPortal } from './records.js';
import { fsKey } from './store.js';
/**
 * Inbound path, design §5. Runs in one transaction. Returns the outcome; the caller answers 200.
 *
 * Loop rule (design §9, rule 1): this module does NOT import outbox.ts. An inbound event can
 * change field_state, history and sf_shadow, and nothing else. It cannot cause a Salesforce call.
 */
export function applyWebhook(store, clock, event, integrationUser) {
    const occurredAt = Date.parse(event.occurredAt);
    return store.tx((d) => {
        // §5 step 2, dedupe. Same eventId = duplicate. Nothing else is written (§5 step 2 wins over §8's wording).
        if (d.processedEvents[event.eventId])
            return 'duplicate';
        d.processedEvents[event.eventId] = {
            eventId: event.eventId,
            receivedAt: clock.now(),
            outcome: null,
            payload: event,
        };
        // §5 step 3, resolve the record
        const rec = resolveRecord(d, event.objectType, event.recordId, event.portalId);
        const values = Object.entries(event.changedFields).map(([field, raw]) => [field, sfToPortal(d, field, raw)]);
        // §5 step 4, echo check. Our own update coming back.
        // An echo carries the value we pushed. That is not always the current value: a portal edit can land
        // while our call is in flight (design §9 amended). So a value matches if it is the current value
        // OR the value our last call sent for that field.
        const isEcho = event.changedBy === integrationUser &&
            values.every(([field, value]) => {
                const key = fsKey(rec.portalId, field);
                const sent = d.pushed[key];
                return d.fieldState[key]?.value === value || (sent !== undefined && sent.value === value);
            });
        let outcome;
        if (isEcho) {
            // Salesforce confirms it holds these values. No state change, no history row: the portal save's own
            // row already records the change. Only the shadow moves, since Salesforce now holds these values.
            for (const [field, value] of values)
                noteSfValue(d, rec.portalId, field, value, occurredAt);
            outcome = 'echo';
        }
        else {
            // §5 step 5, apply per field. Each field is decided on its own (§7, §8 mixed case).
            let anyWon = false;
            for (const [field, value] of values) {
                const won = applyVersioned(d, {
                    portalId: rec.portalId,
                    field,
                    value,
                    version: { ts: occurredAt, src: 'sf', id: event.eventId },
                    actor: event.changedBy,
                    recordedAt: clock.now(),
                });
                anyWon ||= won;
            }
            outcome = anyWon ? 'applied' : 'stale';
        }
        // Design §10 fixed: webhooks do NOT move sync_cursor. Only a completed reconciliation does, so a
        // webhook that gets through during an outage cannot hide the window of lost webhooks.
        d.processedEvents[event.eventId].outcome = outcome;
        return outcome;
    });
}
