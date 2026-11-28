import { noteSfValue } from './apply.js';
import { TokenBucket } from './rateLimiter.js';
import { portalToSf } from './records.js';
import { SfRateLimited, SfRejected, SfUnreachable } from './salesforceClient.js';
import { fsKey } from './store.js';
export const PRODUCTION_TIMINGS = {
    breakerThreshold: 5,
    breakerProbeMs: 30_000,
    backoffBaseMs: 1_000,
    backoffCapMs: 300_000,
    deferMs: 2_000,
    reconcileIntervalMs: 5 * 60_000,
    concurrency: 8,
};
/**
 * Puts a claimed row back to pending. Design §4 allows one pending row per record (a partial unique index).
 * If another pending row exists, this row's fields merge into it and this row closes as merged. Without
 * this, a 429, a backoff, or a restart would break the unique index in Postgres. Payloads are built from
 * field_state at send time, so the merged row still sends the current values.
 */
function requeue(d, id, patch) {
    const row = d.outbox.find((r) => r.id === id);
    if (!row)
        return;
    const other = d.outbox.find((r) => r.id !== id && r.portalId === row.portalId && r.status === 'pending');
    if (other) {
        other.fields = [...new Set([...other.fields, ...row.fields])];
        if (row.op === 'create')
            other.op = 'create';
        row.status = 'done';
        row.lastError = `merged into outbox row ${other.id}`;
        return;
    }
    Object.assign(row, { status: 'pending', ...patch });
}
/**
 * Sync worker, outbound half (design §6, §10).
 *  - Reconciles before it pushes: at start, after the breaker closes, and every reconcileIntervalMs.
 *    While the breaker is open, the reconcile is the probe, so no outbox row is sent until Salesforce
 *    has answered a read.
 *  - Claims due rows, then sends them with bounded concurrency. Every call takes one token first.
 *  - A record has at most one active row at a time, in id order (FIFO per record).
 */
export class OutboxWorker {
    store;
    client;
    clock;
    opts;
    bucket;
    consecutiveFailures = 0;
    breakerOpen = false;
    nextProbeAt = 0;
    needsReconcile = true; // a fresh process reconciles before its first push
    lastReconcileAt = -Infinity;
    reconcileRetryAt = 0;
    constructor(store, client, clock, opts) {
        this.store = store;
        this.client = client;
        this.clock = clock;
        this.opts = opts;
        this.bucket = new TokenBucket(opts.maxRps, clock);
    }
    get status() {
        return {
            rate: this.bucket.rate,
            breakerOpen: this.breakerOpen,
            consecutiveFailures: this.consecutiveFailures,
            needsReconcile: this.needsReconcile,
        };
    }
    /**
     * Call once after a restart. Rows left 'inflight' were never confirmed, so they go back to 'pending'
     * and are resent. That is safe: updates set the same values, creates upsert by External ID.
     */
    recoverAfterRestart() {
        return this.store.tx((d) => {
            const ids = d.outbox.filter((r) => r.status === 'inflight').map((r) => r.id);
            for (const id of ids)
                requeue(d, id, {});
            return ids.length;
        });
    }
    hasActiveRows() {
        return this.store.read((d) => d.outbox.some((r) => r.status === 'pending' || r.status === 'inflight'));
    }
    /** One pass. Returns the number of Salesforce send calls attempted (reconcile calls not counted). */
    async runOnce() {
        if (!this.opts.sendEnabled())
            return 0;
        const now = this.clock.now();
        if (this.breakerOpen && now < this.nextProbeAt)
            return 0;
        if (this.reconcileDue(now)) {
            if (now < this.reconcileRetryAt)
                return 0;
            if (!(await this.runReconcile()))
                return 0;
        }
        return this.sendClaimed(this.claim(50));
    }
    /** Runs until nothing is pending or inflight, or until timeoutMs passes. Returns true if drained. */
    async drain(timeoutMs) {
        const deadline = this.clock.now() + timeoutMs;
        while (this.clock.now() < deadline) {
            if (!this.hasActiveRows())
                return true;
            await this.runOnce();
            await this.clock.sleep(10);
        }
        return !this.hasActiveRows();
    }
    // ---- reconcile ----
    reconcileDue(now) {
        return this.needsReconcile || this.breakerOpen || now - this.lastReconcileAt >= this.opts.reconcileIntervalMs;
    }
    /** Returns true if the reconcile completed. A success also closes the breaker. */
    async runReconcile() {
        const now = this.clock.now();
        try {
            await this.opts.reconcile(() => this.bucket.take());
            this.needsReconcile = false;
            this.lastReconcileAt = this.clock.now();
            this.consecutiveFailures = 0;
            this.breakerOpen = false;
            this.bucket.onSuccess();
            return true;
        }
        catch (err) {
            if (err instanceof SfRateLimited) {
                // Salesforce answered, so it is reachable. Slow down and try again after Retry-After.
                this.bucket.slowDown();
                this.reconcileRetryAt = now + err.retryAfterMs;
                this.consecutiveFailures = 0;
                this.breakerOpen = false;
                return false;
            }
            if (err instanceof SfUnreachable) {
                this.noteUnreachable(now);
                return false;
            }
            throw err; // not expected from a read: surface it
        }
    }
    // ---- sending ----
    async sendClaimed(claimed) {
        let next = 0;
        let calls = 0;
        const errors = [];
        const lane = async () => {
            while (next < claimed.length) {
                const row = claimed[next];
                next += 1;
                if (!this.opts.sendEnabled()) {
                    this.releaseRows([row.id], this.clock.now());
                    continue;
                }
                if (this.breakerOpen) {
                    // Breaker opened during this pass: hand the row back for the next probe.
                    this.releaseRows([row.id], this.nextProbeAt);
                    continue;
                }
                const sent = await this.sendOne(row);
                calls += sent;
            }
        };
        const lanes = Array.from({ length: Math.min(this.opts.concurrency, claimed.length) }, () => lane().catch((err) => {
            errors.push(err);
        }));
        await Promise.all(lanes);
        if (errors.length > 0)
            throw errors[0];
        return calls;
    }
    async sendOne(row) {
        await this.bucket.take(); // every attempt takes a token, retries included
        const p = this.store.read((d) => this.plan(d, row));
        if (p.kind === 'done') {
            this.patchRow(row.id, { status: 'done', lastError: null });
            return 0;
        }
        if (p.kind === 'defer') {
            this.releaseRows([row.id], p.untilMs);
            return 0;
        }
        if (p.kind === 'fail') {
            this.failRow(row.id, p.reason);
            return 0;
        }
        // Record what this call sends BEFORE the call. Salesforce's echo can arrive while the call is in
        // flight, and the echo check needs to recognise it (design §9, amended).
        const sentAt = this.clock.now();
        this.store.tx((d) => {
            for (const [field, value] of Object.entries(p.pushed)) {
                d.pushed[fsKey(p.portalId, field)] = { value, ts: sentAt };
            }
        });
        try {
            let sfId = p.sfId;
            if (sfId === null) {
                sfId = (await this.client.create(p.objectType, p.fields, p.portalId)).sfId;
            }
            else {
                await this.client.update(p.objectType, sfId, p.fields);
            }
            this.onSuccess(row.id, p.portalId, sfId, p.pushed);
        }
        catch (err) {
            this.onFailure(row, err);
        }
        return 1;
    }
    // ---- planning (read-only) ----
    plan(d, row) {
        const rec = d.recordMap[row.portalId];
        if (!rec)
            return { kind: 'done' };
        const fields = {};
        const pushed = {};
        for (const field of row.fields) {
            const fs = d.fieldState[fsKey(row.portalId, field)];
            // Push only fields the portal currently holds. A field Salesforce has since won is superseded,
            // and we never push it back (design §6 step 4).
            if (!fs || fs.versionSrc !== 'portal')
                continue;
            const target = portalToSf(d, field, fs.value);
            if ('waitFor' in target) {
                // The customer's create was rejected, so it will never get an id. Waiting would wait forever.
                const customerFailed = d.outbox.some((r) => r.portalId === target.waitFor && r.status === 'failed');
                if (customerFailed) {
                    return { kind: 'fail', reason: 'customer did not sync to Salesforce, so this contact cannot be created' };
                }
                return { kind: 'defer', untilMs: this.clock.now() + this.opts.deferMs };
            }
            fields[field] = target.value;
            pushed[field] = fs.value;
        }
        if (rec.sfId === null && row.op === 'update') {
            return { kind: 'defer', untilMs: this.clock.now() + this.opts.deferMs };
        }
        if (rec.sfId !== null && Object.keys(fields).length === 0)
            return { kind: 'done' };
        return {
            kind: 'send',
            objectType: rec.objectType,
            portalId: row.portalId,
            sfId: rec.sfId,
            fields,
            pushed,
        };
    }
    // ---- outcomes ----
    onSuccess(id, portalId, sfId, pushed) {
        const now = this.clock.now();
        this.store.tx((d) => {
            const row = d.outbox.find((r) => r.id === id);
            if (row) {
                row.status = 'done';
                row.lastError = null;
            }
            const rec = d.recordMap[portalId];
            if (rec && sfId) {
                if (rec.sfId === null)
                    rec.sfId = sfId;
                else if (rec.sfId !== sfId)
                    rec.flagged = 'Salesforce id mismatch';
            }
            // Salesforce now holds what we pushed. Record that as the shadow (design §4).
            for (const [field, value] of Object.entries(pushed))
                noteSfValue(d, portalId, field, value, now);
        });
        this.bucket.onSuccess();
        this.consecutiveFailures = 0;
        this.breakerOpen = false;
    }
    onFailure(row, err) {
        const now = this.clock.now();
        if (err instanceof SfRateLimited) {
            // Not a failure. Halve the rate and wait Retry-After. The attempt count does not change.
            this.bucket.slowDown();
            this.store.tx((d) => requeue(d, row.id, { nextAttemptAt: now + err.retryAfterMs, lastError: err.message }));
            return;
        }
        if (err instanceof SfRejected) {
            // Salesforce answered and refused. The breaker closes, since the service is reachable.
            this.consecutiveFailures = 0;
            this.breakerOpen = false;
            this.failRow(row.id, err.message);
            return;
        }
        if (err instanceof SfUnreachable) {
            this.noteUnreachable(now);
            const attempts = row.attempts + 1;
            const nextAttemptAt = this.breakerOpen ? this.nextProbeAt : now + this.backoffMs(attempts);
            this.store.tx((d) => requeue(d, row.id, { attempts, nextAttemptAt, lastError: err.message }));
            return;
        }
        // Not a Salesforce error: a bug. Release the row and surface it.
        this.releaseRows([row.id], now);
        throw err;
    }
    /** Counts an unreachable failure and opens the breaker at the threshold (design §6). */
    noteUnreachable(now) {
        this.consecutiveFailures += 1;
        if (this.breakerOpen || this.consecutiveFailures >= this.opts.breakerThreshold) {
            this.breakerOpen = true;
            this.nextProbeAt = now + this.opts.breakerProbeMs;
            this.needsReconcile = true; // whatever we missed while down must be pulled before the next push
        }
    }
    /** Equal jitter exponential backoff: between half and all of min(cap, base * 2^(n-1)). */
    backoffMs(attempts) {
        const exp = Math.min(this.opts.backoffCapMs, this.opts.backoffBaseMs * 2 ** (attempts - 1));
        return exp / 2 + Math.random() * (exp / 2);
    }
    failRow(id, reason) {
        this.store.tx((d) => {
            const r = d.outbox.find((x) => x.id === id);
            if (!r)
                return;
            r.status = 'failed';
            r.lastError = reason;
            const rec = d.recordMap[r.portalId];
            if (rec)
                rec.flagged = reason;
        });
        this.opts.alert(`outbox row ${id} failed: ${reason}`);
    }
    // ---- row bookkeeping ----
    /**
     * Claims due rows and marks them 'inflight'. Per record, only the oldest active row
     * (pending or inflight) can be claimed. That keeps order per record.
     */
    claim(limit) {
        const now = this.clock.now();
        return this.store.tx((d) => {
            const heads = new Map();
            const active = d.outbox
                .filter((r) => r.status === 'pending' || r.status === 'inflight')
                .sort((a, b) => a.id - b.id);
            for (const r of active) {
                if (!heads.has(r.portalId))
                    heads.set(r.portalId, r);
            }
            const due = [...heads.values()]
                .filter((r) => r.status === 'pending' && r.nextAttemptAt <= now)
                .sort((a, b) => a.id - b.id)
                .slice(0, limit);
            for (const r of due)
                r.status = 'inflight';
            return due.map((r) => ({ ...r, fields: [...r.fields] }));
        });
    }
    releaseRows(ids, untilMs) {
        if (ids.length === 0)
            return;
        this.store.tx((d) => {
            for (const id of ids)
                requeue(d, id, { nextAttemptAt: untilMs });
        });
    }
    patchRow(id, patch) {
        this.store.tx((d) => {
            const r = d.outbox.find((x) => x.id === id);
            if (r)
                Object.assign(r, patch);
        });
    }
}
