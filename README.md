# Two-way sync: portal ↔ Salesforce (demo)

Code for `02-design-doc.md`. TypeScript on Node.js 20+, no other runtime. Salesforce is a fake CRM written for this demo.

## Run

```sh
npm install
npm run demo
```

`npm run demo` builds, then runs the scenarios. Each check prints PASS or FAIL. The exit code is non-zero if any check fails. The run takes a few seconds. The demo sets the Salesforce cap to 20 rps so the limiter is visible. Override with `SF_MAX_RPS=80 npm run demo`.

## What the demo proves

| Design rule | Where | Demo section |
|---|---|---|
| Duplicate webhook: 200, no state change, no history row | `inbound.ts` step 2 | 4 |
| Bad signature: 401 | `webhookServer.ts` | 4 |
| Older webhook after a newer one: kept in history, `became_current = false` | `inbound.ts`, `apply.ts` | 5 |
| Sync loop: our update comes back, no history row, no outbound call | `inbound.ts` step 4 (echo), structural rule (`inbound.ts` does not import `outbox.ts`) | 2, 3 |
| Per-field versions: different fields both survive; newer `(ts, src, id)` is current | `versioning.ts`, `apply.ts` | 3 |
| Portal create: External ID upsert, customer before contact | `portalSave.ts`, `outboxWorker.ts` `plan()` | 6 |
| Outage: queued calls survive a restart; breaker opens; reconcile before drain; superseded fields not pushed | `outboxWorker.ts`, `reconcile.ts` | 7 |
| 429 halves the rate; the call is kept | `rateLimiter.ts`, `outboxWorker.ts` | 8 |

## Layout

```
src/
  store.ts          tables from design §4 (JSON-file backed), atomic tx() with rollback
  versioning.ts     the version tuple and its comparison (design §7)
  apply.ts          writes one field version: history row always, current value if newer, sf_shadow
  records.ts        record resolution (portalId echo attach), lookup translation (customer)
  fields.ts         the 9 fields in scope, input validation
  inbound.ts        webhook → database, one transaction (design §5). No outbox import.
  webhookSchema.ts  schema check for webhook bodies
  webhookServer.ts  POST /webhooks/salesforce: HMAC + timestamp check (401), schema (400), apply, 503 on overload
  portalSave.ts     portal create / edit: actor from session, time from clock, outbox upsert (design §6)
  outbox.ts         enqueue with coalescing (one pending row per record)
  outboxWorker.ts   claim, token per call, plan from field_state, response handling, backoff, circuit breaker
  rateLimiter.ts    token bucket with adaptive rate (halve on 429, +5 rps per 10 s of success)
  reconcile.ts      queryChangedSince, diff against sf_shadow (design §10)
  salesforceClient.ts  client interface and error classes
  fakeCrm.ts        fake Salesforce: records, webhooks, down / 429 controls
  demo.ts           scenarios and assertions
sql/schema.sql      the Postgres schema this maps to
```

## Decisions

- **Two processes in the design, one codebase here.** `webhook-receiver` and `sync-worker` are separate modules (`webhookServer.ts` + `inbound.ts`, and `outboxWorker.ts` + `reconcile.ts`). The demo runs both in one process. They share only the store, the same as they would share Postgres rows.
- **Version clocks.** Webhook version = `occurredAt`. Portal version = commit time from the clock. Ties go to `sf`, then compare `version_id`.
- **Actor.** The portal actor comes from the session. `editedBy` in a request body is never read.
- **Shadow.** `sf_shadow` is set by a Salesforce edit, an echo, or a successful push. Reconciliation applies only fields that differ from it.
- **Reconcile before push, enforced in the worker.** The worker reconciles at start, after a breaker opens (the reconcile is the probe), and every 5 minutes. It never sends an outbox row before a reconcile has completed.
- **Echo check, amended.** An echo matches the current value or the value our last call sent for that field (`pushed_values`). A portal edit made while our call is in flight can therefore not be overwritten by the echo of the older value.
- **sync_cursor moves only on reconcile.** A webhook that gets through during an outage cannot hide the window of lost webhooks.
- **Portal versions strictly increase.** Two saves in the same millisecond keep commit order, so the later save wins.
- **Rate.** The token bucket has capacity 1 (no burst), so no sliding one-second window exceeds the cap. `maxRps` is validated to be in (0, 100].
- **Requeue merges.** A claimed row returned to pending merges into an existing pending row for the same record, so the one-pending-row rule holds.

## Deviations from the design (and why)

- **Store is a JSON file, not Postgres.** No Postgres is available in this environment, and the brief asks for Node alone. `store.ts` gives the same atomic-commit behaviour for the demo. Each `tx()` clones the state and rewrites the file, so it is O(total state) per commit and only suitable for the demo. `sql/schema.sql` is the production target.
- **Two columns and one status are added to the design's schema.** `sf_shadow_ts` (needed for "newer than the shadow"), `outbox.status = 'inflight'` (lets the worker hold a claimed call while a new edit goes into a new row), and `record_map.flagged` (B10).
- **Shortened timings in the demo.** Backoff base 20 ms (production 1 s), breaker probe 100 ms (production 30 s), contact defer 20 ms (production 2 s). Production values are `PRODUCTION_TIMINGS` in `outboxWorker.ts`.
- **Bounded concurrency.** Up to `concurrency` calls (default 8) run at once, and the token bucket is still the only gate on rate. Sequential sends would cap throughput at 1 / latency, far below the 70 calls/s the drain arithmetic assumes.

## Known gaps (left out, as the design says, or not yet handled)

- Deletes, OAuth, a visual UI, a second region, and a load test against real Salesforce are all out of scope.
- Owner mapping (B11) is not built. `owner` is stored as a plain string.
- A lookup to a Salesforce record we have never seen is kept as the raw Salesforce id (`records.ts` `sfToPortal`).
- `findBySfId` and `resolveRecord` scan all records. In Postgres they are index lookups.
- The `NOTIFY` wake-up is not built. The worker is driven by `drain()` / `runOnce()`. Production would wake on `NOTIFY` or poll every second. The 5-minute safety-net reconcile runs as a check inside `runOnce()`, not as a separate timer.
- Design §8 and §5 disagree on whether a duplicate webhook is logged. The code follows §5 (nothing written). The design text should be made consistent.
- Only portal-created or Salesforce-created records that are fully covered by the field allow-list are handled.
