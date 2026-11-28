import { SfRateLimited, SfRejected, SfUnreachable } from './salesforceClient.js';
/**
 * A stand-in for the client's Salesforce. This is not an emulator. It keeps records, emits
 * webhooks the way Salesforce would, and exposes controls for the demo:
 *  - down: every API call fails as unreachable, and webhooks are not delivered
 *    (an edit made while down is lost to us, design §10),
 *  - rateLimitNext: the next N API calls answer 429.
 */
export class FakeCrm {
    clock;
    integrationUser;
    sink;
    records = new Map();
    idSeq = 0;
    eventSeq = 0;
    down = false;
    rateLimitNext = 0;
    /** Count of API calls we made. Inbound work must never increase it. */
    apiCalls = 0;
    /**
     * One-shot hook that runs inside the next create or update, before Salesforce applies it.
     * The demo uses it to land a portal edit while our call is in flight.
     */
    beforeWrite = null;
    constructor(clock, integrationUser, sink) {
        this.clock = clock;
        this.integrationUser = integrationUser;
        this.sink = sink;
    }
    // ---- SfClient (our side calls these) ----
    async create(objectType, fields, externalId) {
        this.gate();
        await this.runBeforeWrite();
        const existing = [...this.records.values()].find((r) => r.externalId === externalId);
        if (existing) {
            // Upsert by External ID: a resend after a lost response is safe.
            this.apply(existing, fields, this.integrationUser);
            await this.emit(existing, fields, this.integrationUser);
            return { sfId: existing.sfId };
        }
        const rec = this.insert(objectType, fields, externalId, this.integrationUser);
        // Webhook before the response, the race that portalId exists for (design §2).
        await this.emit(rec, fields, this.integrationUser);
        return { sfId: rec.sfId };
    }
    async update(objectType, sfId, fields) {
        this.gate();
        await this.runBeforeWrite();
        const rec = this.require(objectType, sfId);
        this.apply(rec, fields, this.integrationUser);
        await this.emit(rec, fields, this.integrationUser);
    }
    async queryChangedSince(objectType, sinceMs) {
        this.gate();
        return [...this.records.values()]
            .filter((r) => r.objectType === objectType && r.lastModified >= sinceMs)
            .map(copy);
    }
    // ---- Sales-side changes, as a Salesforce user makes them in the UI ----
    async userCreate(objectType, fields, changedBy) {
        const rec = this.insert(objectType, fields, null, changedBy);
        if (!this.down)
            await this.emit(rec, fields, changedBy);
        return rec.sfId;
    }
    async userEdit(sfId, fields, changedBy) {
        const rec = this.records.get(sfId);
        if (!rec)
            throw new Error(`no Salesforce record ${sfId}`);
        this.apply(rec, fields, changedBy);
        if (!this.down)
            await this.emit(rec, fields, changedBy);
    }
    // ---- Test and demo helpers ----
    peek(sfId) {
        const rec = this.records.get(sfId);
        return rec && copy(rec);
    }
    findAll(objectType, field, value) {
        return [...this.records.values()]
            .filter((r) => r.objectType === objectType && r.fields[field] === value)
            .map(copy);
    }
    // ---- internals ----
    gate() {
        this.apiCalls += 1;
        if (this.down)
            throw new SfUnreachable('timeout connecting to Salesforce');
        if (this.rateLimitNext > 0) {
            this.rateLimitNext -= 1;
            throw new SfRateLimited(200);
        }
    }
    async runBeforeWrite() {
        const hook = this.beforeWrite;
        this.beforeWrite = null;
        if (hook)
            await hook();
    }
    require(objectType, sfId) {
        const rec = this.records.get(sfId);
        if (!rec || rec.objectType !== objectType)
            throw new SfRejected(`unknown ${objectType} ${sfId}`);
        return rec;
    }
    insert(objectType, fields, externalId, changedBy) {
        this.idSeq += 1;
        const sfId = `SF${objectType === 'Customer' ? 'C' : 'K'}${String(this.idSeq).padStart(6, '0')}`;
        const rec = {
            sfId,
            objectType,
            externalId,
            fields: { ...fields },
            lastModified: this.clock.now(),
            lastModifiedBy: changedBy,
        };
        this.records.set(sfId, rec);
        return rec;
    }
    apply(rec, fields, changedBy) {
        Object.assign(rec.fields, fields);
        rec.lastModified = this.clock.now();
        rec.lastModifiedBy = changedBy;
    }
    async emit(rec, changedFields, changedBy) {
        this.eventSeq += 1;
        const event = {
            eventId: `evt_${String(this.eventSeq).padStart(4, '0')}`,
            recordId: rec.sfId,
            objectType: rec.objectType,
            occurredAt: new Date(this.clock.now()).toISOString(),
            changedBy,
            changedFields: { ...changedFields },
        };
        if (rec.externalId)
            event.portalId = rec.externalId;
        await this.sink(event);
    }
}
function copy(rec) {
    return { ...rec, fields: { ...rec.fields } };
}
