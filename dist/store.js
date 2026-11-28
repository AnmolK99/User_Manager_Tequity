import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
export function fsKey(portalId, field) {
    return `${portalId}|${field}`;
}
function emptyData() {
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
    file;
    data;
    constructor(file = null) {
        this.file = file;
        this.data = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : emptyData();
    }
    /** work must be synchronous. Do not await inside it. */
    tx(work) {
        const before = structuredClone(this.data);
        try {
            const result = work(this.data);
            this.persist();
            return result;
        }
        catch (err) {
            this.data = before;
            throw err;
        }
    }
    /** Read-only view. Callers must copy anything they keep. */
    read(query) {
        return query(this.data);
    }
    persist() {
        if (!this.file)
            return;
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, JSON.stringify(this.data));
        renameSync(tmp, this.file);
    }
}
