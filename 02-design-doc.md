# Two-Way Sync of Customer and Contact Records: Design

Author: Anmol · Status: Draft for review

## 1. Assumptions and open questions

Full list, with "what changes if the answer goes the other way": see `01-open-questions.md`. The ones the numbers below depend on:

| Assumption | Value used |
|---|---|
| Peak edit rate | 20 edits/s total: **10 portal edits/s** (outbound), 10 Salesforce edits/s (inbound). Quiet hour ~1/s. |
| Webhook payload | **Changed fields only**. The full-record case is handled by the shadow-diff rule (§7). |
| Rate we run at | **80 rps** of the 100 rps cap (20% headroom for probes, reconciliation and other quota users). |
| Recovery API | Salesforce supports a "changed since T" query, ~2,000 records per call (**assumption, not in the brief**). |
| Batch API | **Not used.** One record per call (conservative). |
| Clock skew | Salesforce and our servers are NTP-synced, skew < 1 s. |

## 2. Systems, who calls whom, and the interfaces

```
 Sales user                                   Finance / CS user
     |                                              |
     v                                              v
 Salesforce  --(A) HTTPS webhook--------->  [webhook-receiver]  --+
 (their DB)                                                       |
     ^                                      [portal API] ---------+--> Postgres
     |                                                            |   (field_state, field_history,
     +------(B) HTTPS record API----------  [sync-worker]  <------+    outbox, processed_events,
            create / update / query                                    record_map, sync_cursor)
```

**Network boundary:** the public internet, between Salesforce and our three processes. Everything to the right of it is ours.

**Two processes, one codebase, one database.**
- `webhook-receiver` serves path (A). It is stateless, scales horizontally, and never calls Salesforce.
- `sync-worker` serves path (B): the outbox drain, plus reconciliation after an outage.
- **What crosses between them: only Postgres rows.** There are no direct calls between them. The portal API writes `outbox` rows, and the worker reads them.
- Why two: the receiver must stay fast and available while Salesforce is down. The worker is the only holder of the rate limiter, so the cap is enforced in one place. (A single service also works, as long as the limiter is shared. Splitting them keeps a Salesforce outage from tying up webhook-handling threads.)

**Interface (A): inbound webhook**, `POST /webhooks/salesforce`
```json
{
  "eventId": "evt_1001",
  "recordId": "0031A00000Abc",
  "objectType": "Contact",
  "occurredAt": "2026-11-02T11:30:04.000Z",
  "changedBy": "sales.user@client.example",
  "changedFields": { "phone": "+919876543210" },
  "portalId": "7f3c…"
}
```
- Added field `portalId`: the value of our External ID field on the Salesforce record, if set. **Why:** when we create a record in Salesforce, its webhook can arrive before the create's API response has been stored. `portalId` lets us match it to our row instead of creating a duplicate. (Depends on assumption B6.)
- Header `X-Signature`: HMAC-SHA256 of the body, plus a timestamp (B9).
- Responses: `200` applied or duplicate · `400` malformed · `401` bad signature · `503` overloaded (Salesforce retries, B3).

**Interface (B): outbound Salesforce record API** (we are the client)
- `create(objectType, fields, externalId)`, as an upsert by External ID so a retry is safe (B6)
- `update(objectType, sfId, changedFields)`
- `queryChangedSince(objectType, ts)`, for reconciliation only (A3, assumption)
- Salesforce may return: `2xx` success · `429/503` slow down (honour `Retry-After`) · `4xx` rejected · timeout / network error = unreachable.

**Interface (C): portal save** (internal, our portal API to our DB)
- Input: the sample portal edit (`recordId`, `objectType`, `changedFields`).
- `editedBy` in the body is **ignored**. The actor comes from the authenticated session.
- The time comes from Postgres: `now()` at commit.

## 3. Subproblems, in build order

| Order | Subproblem | Why this position |
|---|---|---|
| 1 | **Per-field versioned state and append-only history** | Riskiest: a wrong model silently loses changes, and every rule below reads and writes it. |
| 2 | **Version comparison rule** (which edit is current) | Compares two clocks. Must be decided before any apply logic. |
| 3 | **Inbound apply**: verify → dedupe → per-field compare → echo check | Covers 3 of the 4 required rules (duplicate, out of order, loop). |
| 4 | **Portal save with transactional outbox** | Makes outbound work durable. Without it, nothing survives a restart. |
| 5 | **Outbound worker**: rate limiter, retry/backoff, 429, circuit breaker | Enforces the cap. Depends on 4. |
| 6 | **Creates and ID mapping** | Needs a working update path first. Adds the External ID and the customer-before-contact dependency. |
| 7 | **Outage catch-up and reconciliation** | Biggest external unknown (A3), but builds on 1–6. Asked about first, built last. |
| 8 | **Metrics and alerts** | Last, once the things to measure exist. |

Components exist only because a subproblem needs them: the outbox table (4), the token bucket (5), `record_map` (6), `sync_cursor` (7). **Rejected:** Kafka/RabbitMQ for outbound. Writing to Postgres and publishing to a broker are two separate writes, so a crash between them loses the edit. The outbox commits in the same transaction as the edit, and 80 rps is well within what Postgres can handle.

## 4. Data we store (Postgres)

```sql
record_map (
  portal_id   uuid PRIMARY KEY,
  object_type text NOT NULL,          -- 'Customer' | 'Contact'
  sf_id       text UNIQUE             -- NULL until the Salesforce create succeeds
);

field_state (                         -- current value, one row per record per field
  portal_id   uuid, field text,
  value       text,
  version_ts  timestamptz NOT NULL,   -- occurredAt (Salesforce) or commit time (portal)
  version_src text NOT NULL,          -- 'sf' | 'portal'
  version_id  text NOT NULL,          -- eventId or portal edit id (tie-break)
  actor       text NOT NULL,
  sf_shadow   text,                   -- last value seen from Salesforce (full-record / reconciliation diff)
  PRIMARY KEY (portal_id, field)
);

field_history (                       -- append-only, never updated or deleted
  id bigserial PRIMARY KEY,
  portal_id uuid, field text, value text,
  version_ts timestamptz, version_src text, version_id text, actor text,
  became_current boolean,             -- false = arrived late or lost a conflict; still kept
  recorded_at timestamptz DEFAULT now()
);

processed_events (                    -- dedupe and raw log
  event_id    text PRIMARY KEY,
  received_at timestamptz DEFAULT now(),
  outcome     text,                   -- applied | duplicate | echo | stale
  payload     jsonb                   -- raw webhook; retention 30 days (B2)
);

outbox (                              -- pending calls to Salesforce; survives restarts
  id bigserial PRIMARY KEY,
  portal_id uuid NOT NULL,
  op text NOT NULL,                   -- 'create' | 'update'
  fields text[] NOT NULL,             -- which fields to push (values read at send time)
  status text NOT NULL,               -- pending | done | failed
  attempts int DEFAULT 0,
  next_attempt_at timestamptz DEFAULT now(),
  last_error text,
  created_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX one_pending_per_record ON outbox (portal_id) WHERE status = 'pending';

sync_cursor (name text PRIMARY KEY, ts timestamptz);  -- last Salesforce change seen, per object type
```

**Coalescing:** at most one pending outbox row per record. A second portal edit merges its field names into that row's `fields`. The worker reads **current** values from `field_state` when it sends, so N edits to one record become one API call.

**Size:** 5M records × ~8 fields = 40M `field_state` rows. History grows by about one row per edit.

## 5. Inbound path: webhook to our database

All of this runs in `webhook-receiver`, in **one transaction**, before returning 200.

1. **Check.** Verify the HMAC signature (`401` on failure) and the schema: known `objectType`, only allowed fields, valid `occurredAt` (`400` on failure).
2. **Dedupe.** `INSERT INTO processed_events (event_id, …) ON CONFLICT DO NOTHING`. If no row was inserted, it is a **duplicate**: commit and return `200`. Nothing else is written.
3. **Resolve the record.** Look up `record_map` by `sf_id`. Not found but `portalId` present: attach the `sf_id` to that row (the echo of our own create). Neither found: a new Salesforce-created record, so insert a `record_map` row.
4. **Echo check (loop rule, §9).** If `changedBy` is our integration user and every value equals the current `field_state` value, mark the event `echo` and stop.
5. **Apply per field.** For each field in `changedFields`: `SELECT … FOR UPDATE` on `field_state`. **Always** insert a `field_history` row. If the incoming version is newer (§7), update `field_state` and set `became_current = true`. Otherwise `became_current = false`. Set `sf_shadow` to the incoming value if it is newer than the shadow.
6. **Never write to `outbox`.**
7. Commit and return `200`. Under overload (DB pool exhausted), return `503`. Salesforce retries (B3), and dedupe makes the retry safe.

Latency: one small transaction, a few milliseconds. Salesforce→portal is visible as soon as Salesforce sends the webhook, well inside 30 s.

## 6. Outbound path: portal edit to a Salesforce API call

**Portal save (portal API), one transaction:**
1. Actor = session user. `version_ts = now()`. `version_id` = new edit UUID.
2. For each changed field: insert into `field_history`, and update `field_state` if newer (§7).
3. Upsert the outbox row (`op='update'`, or `'create'` for a new record), merging field names into the pending row.
4. Commit, then `NOTIFY outbox` to wake the worker.

**Sync worker loop:**
1. Wake on `NOTIFY`, or every 1 s as a fallback.
2. `SELECT … FROM outbox WHERE status='pending' AND next_attempt_at <= now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 50`.
3. For each row, **take one token** from the bucket (rate = `SF_MAX_RPS`, default 80). Every attempt takes a token, retries included, so the cap covers retries.
4. Build the payload from `field_state`, **sending only fields whose `version_src = 'portal'`**. If a newer Salesforce edit has since won a field, that field is dropped (we never push a value Salesforce has already superseded).
5. A contact create whose customer has no `sf_id` yet is deferred, with `next_attempt_at = now() + 2 s`.
6. Handle the response:

| Salesforce response | Action |
|---|---|
| `2xx` | `status='done'`. For a create, store `sf_id` in `record_map` in the same transaction. |
| `429` / `503` | Keep the row. Wait `Retry-After` (or 1 s). **Halve the bucket rate**, then raise it again by +5 rps every 10 s of success, back up to `SF_MAX_RPS`. Attempts are not counted as failures. |
| Timeout / network error / `5xx` | Keep the row. Exponential backoff with jitter (1 s → 2 s → … capped at 5 min). After 5 consecutive failures, **open the circuit breaker**: stop sending and probe once every 30 s. The first successful probe closes it. |
| `4xx` validation error | `status='failed'`, store `last_error`, alert, and flag the record in the portal (B10). |

Env/config: `SF_MAX_RPS` (default 80; set lower in the demo), and `SF_SEND_ENABLED` as a manual kill-switch overriding the breaker.

**Restart durability:** state lives only in the `outbox` table. A crash mid-call leaves the row `pending`, so it is resent after restart. Updates are idempotent (same values), and creates are upserts by External ID, so a resend is safe.

**Latency:** at 10 portal edits/s against an 80-token bucket, the queue is nearly empty. Typical delay is notify wake-up plus one HTTPS call, about 1–2 s.

## 7. The rule when both sides change the same record

**The decision is per field, never per record.** Edits to different fields always both survive, because they touch different `field_state` rows.

**For the same field, the version is the tuple `(version_ts, version_src, version_id)`, and the newer tuple is current:**
- Webhook: `version_ts` = **`occurredAt`** (Salesforce's clock).
- Portal save: `version_ts` = **Postgres `now()` at commit** (our clock). The request carries no time, and we would not trust a client time if it did.
- Tie on `version_ts`: `'sf'` beats `'portal'` (an arbitrary but fixed choice, so every worker decides the same way). A tie on the same side is broken by comparing `version_id` as a string.

**The losing value is never dropped.** It is a `field_history` row with `became_current = false`, holding its actor and time. So "who changed the phone" and "who changed the city" are both answered, and earlier edits stay on record.

**Brief scenario walkthrough:**
1. Sales creates a contact → webhook → `record_map` and `field_state` rows (all fields, `src=sf`).
2. Finance sets city = Noida → `field_state.city` (`src=portal`) → outbox → Salesforce updated.
3. Sales changes phone → webhook `{phone}` → only `field_state.phone` changes. City stays Noida.
4. History holds: city by finance.user at T2, phone by sales.user at T3, plus the original values.

**Two portal users, same field:** the later commit wins, and the earlier one is in history (A4). Salesforce receives only the current value, because of coalescing.

**Full-record webhook (if A2 goes the other way):** a field counts as changed only if its value differs from `sf_shadow`. Unchanged fields are ignored, so they cannot overwrite a newer portal edit just because they carry a fresh `occurredAt`.

**Skew:** a cross-side edit to the same field less than 1 s apart could be ordered wrongly by clock skew (B4). Both values stay in history, so the data is not lost, only the choice of current value could be wrong.

## 8. Duplicate webhook, and older webhook after a newer one

| Case | Detection | Rule |
|---|---|---|
| **Duplicate** | `eventId` already in `processed_events` (primary-key conflict) | Return `200`. **No state change, no history row.** Outcome is logged on the existing row. |
| **Older after newer** | New `eventId`, but the field's incoming `occurredAt` is older than `field_state.version_ts` | Write a **history row with `became_current = false`**. The current value is unchanged. Return `200`. |
| **Mixed** (one webhook, some fields newer, some older) | Per-field comparison | Each field is decided on its own. |

Open question B1: if a redelivery can carry a **new** `eventId`, add a unique content hash on `(recordId, occurredAt, changedFields)` as a second dedupe key.

## 9. The rule that stops a loop

1. **Structural rule (primary): only portal saves write to `outbox`.** The inbound path has no code that enqueues outbound work. An echo can update at most `field_state`. It can never cause another Salesforce call. So the loop cannot form, whatever the echo contains.
2. **Echo filter (secondary, keeps history clean):** a webhook with `changedBy` = our integration user and values equal to the current values is logged as `echo`. No history row is written, because the portal edit's own history row already records the change with the real actor.
3. **Stale echo:** if a newer portal edit happened after the one being echoed, the echo's `occurredAt` is older, so §7 keeps it from becoming current.
4. **Salesforce automation:** `changedBy` = integration user with *different* values (a trigger changed something after our update) is treated as a normal Salesforce edit and applied (B12). It still does not enqueue outbound work.

## 10. The 6-hour Salesforce outage

**What is on disk:**
- Every portal edit made during the outage: `field_state` + `field_history` + an `outbox` row, all committed. Restarts lose nothing.
- `sync_cursor`: the latest Salesforce change time we have seen (per object type), updated by every applied webhook.

**During the outage:** the circuit breaker is open. The worker sends one probe every 30 s (720 probes over 6 h, well under the cap). Webhooks that still arrive are applied normally.

**Recovery, in this order:**
1. **Reconcile first.** `queryChangedSince(sync_cursor − 5 min margin)` pulls every record Salesforce changed during the window, including those whose webhooks were lost. Each result is applied as a full-record update using the `sf_shadow` diff (§7). `version_ts` = the record's `LastModifiedDate`. Actor = `LastModifiedBy` (record-level: an approximation. Per-field actor would need Salesforce's field-history API, which is an assumption).
   **Why first:** our `field_state` then knows about Salesforce edits made during the outage before we push. §6 step 4 drops any portal field that Salesforce has since superseded, so we never overwrite a newer Salesforce value with a stale portal one.
2. **Drain the outbox** in FIFO order (oldest first) at the bucket rate.

**Arithmetic (assumed 10 portal edits/s, 10 Salesforce edits/s, 80 rps budget):**

| Item | Calculation | Result |
|---|---|---|
| Outage length | 6 h × 3,600 s | 21,600 s |
| Outbound backlog (worst case, no coalescing) | 10 edits/s × 21,600 s | **216,000 calls** |
| Salesforce records changed during the outage | 10 edits/s × 21,600 s | 216,000 records |
| Reconciliation calls | 216,000 ÷ 2,000 per page | **108 calls** (≈ 1.4 s at 80 rps) |
| Live portal traffic during the drain | | 10 calls/s |
| Rate left for the backlog | 80 − 10 | **70 calls/s** |
| **Drain time** | 216,000 ÷ 70 | 3,086 s = **51.4 minutes** |
| Disk for the backlog | 216,000 rows × ~0.5 KB | ~108 MB |

- **Coalescing** only makes this shorter (repeat edits to one record merge into one call). 51.4 minutes is the upper bound.
- If Salesforce throttles us with 429s during the drain, the rate halves and recovers (§6), so the drain takes longer. That is acceptable: no work is lost.
- With a batch API (B7, 200 records per call): 216,000 ÷ 200 = 1,080 calls, which at 70/s is about **15 seconds**.
- New portal edits join the back of the queue, so they wait up to 51 minutes during catch-up. The 30-second target applies only while both systems are up.

**Safety net:** the same reconciliation runs every 5 minutes in normal operation. With a 5-minute window, that is about 3,000 changed records = 2 calls. It catches webhooks lost outside an outage at almost no cost against the cap.

## 11. Three numbers to watch, and when to call someone

| Metric | Normal | Page someone when |
|---|---|---|
| **Age of the oldest pending outbox row** (circuit closed) | < 2 s | **> 60 s for 5 min**: we are breaching the 30-second target. While the circuit is open, page once at 15 min of Salesforce downtime. |
| **Reconciliation drift**: records found by the 5-minute reconciliation that never came through a webhook | ~0 | **> 1% of Salesforce changes in an hour**: webhooks are being lost. |
| **Outbox rows `failed`** (Salesforce rejected the edit) | 0 | **> 0** opens a ticket; **> 20 in an hour** pages someone (a validation rule or mapping is broken). |

Also on the dashboard: 429 rate, bucket rate, webhook 4xx rate (signature failures could mean a misconfiguration or an attack).

## 12. Left out this weekend

- Deletes (and the merge/undelete cases they bring).
- Salesforce login / OAuth token refresh: the client is assumed to hold a valid token.
- Any visual UI, including the "your edit lost to a newer change" message in the portal.
- A second region, failover, and DB replication.
- A load test against real Salesforce (the demo uses a fake CRM).
- Per-field actor recovery for edits found only by reconciliation (needs Salesforce's field-history API).
- Archiving and partitioning of `field_history`.
