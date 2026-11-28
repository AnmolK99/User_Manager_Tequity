# Assumptions and Open Questions

Each row: the question we would ask, the assumption we design on, and what changes if the answer goes the other way.

## A. Questions the brief asks us to answer

| # | Question | Assumption we design on | If the answer goes the other way |
|---|---|---|---|
| A1 | Peak and quiet-hour edit rate? | Peak **20 edits/s** total (10 portal, 10 Salesforce). Quiet hour ~1 edit/s. | At 10x (100 portal edits/s), outbound alone hits the 100 rps cap with no room for retries, so per-record coalescing and a batch API become mandatory, not optional. |
| A2 | Does a webhook carry changed fields only, or the full record? | **Changed fields only.** | Full record: every field carries the same `occurredAt`, so a stale, unchanged value could beat a newer pending portal edit. We keep a per-field "last value seen from Salesforce" shadow and treat only fields that differ from it as changed. |
| A3 | Can we query Salesforce for records changed during the outage? | **Yes**: a "changed since T" query (e.g. SOQL on `SystemModstamp`). It returns ~2,000 rows per call and counts against our cap. **Marked as an assumption: not in the brief.** | If we only have get-by-ID, recovery means re-reading all 5M records one at a time: 5,000,000 / 80 rps = 62,500 s ≈ **17.4 hours**. Not acceptable, so we would ask Salesforce to replay the webhooks instead. |
| A4 | Two portal users edit the same field: what does the other user see, and what do we send Salesforce? | Later commit wins. The earlier value stays in history. The other user sees the new value on refresh. We send Salesforce **only the current value**. | If they want optimistic locking, a stale save is rejected (HTTP 409) and the user must reload. The data model doesn't change, only the portal save API (it needs an expected-version field). |
| A5 | What do we trust for order on a portal edit (the sample has no time field)? | **Postgres commit time (`now()`)** as the version. Actor = **authenticated session user**, never taken from the request body. | If they want client-side time: we refuse to trust it for ordering (browser clocks drift and can be tampered with), but we store it as an informational field. |

## B. Other questions that change the design

| # | Question | Assumption we design on | If the answer goes the other way |
|---|---|---|---|
| B1 | **Duplicate webhooks: process both, or only one? Can a redelivery carry the same `eventId`?** | Redelivery carries the **same `eventId`**. Process once, using a unique constraint on `eventId`. | New `eventId` on redelivery: we add a content-hash dedupe on `recordId + occurredAt + changedFields`. If they want both processed, history keeps both rows and the current value is unaffected (idempotent). |
| B2 | **Retention for the raw webhook log?** | Raw payloads kept **30 days**. Field history kept **permanently**. | Shorter retention or a personal-data masking rule: we mask phone/email in raw logs. Field history may need a legal-hold exception (it contains the same data). |
| B3 | Does Salesforce retry a failed webhook (non-2xx), and for how long? | Yes, with backoff. So we apply synchronously and return 503 under overload. | No retry: we must persist the webhook (store-first inbox table) before returning 200, and apply it asynchronously. |
| B4 | What clock skew is acceptable between Salesforce and our server? | Both NTP-synced, skew < 1 s. Cross-side same-field edits within 1 s are rare and both stay in history. | If not acceptable: order everything on Salesforce's clock by reading `LastModifiedDate` from the API response after each push. More API reads, more complexity. |
| B5 | Do webhooks for our own updates show `changedBy` = our integration user? | Yes. Used as a second layer of loop detection. | If not: we rely on the structural rule (inbound changes never create outbound work) plus a value-equality check against what we last sent. |
| B6 | Can we use an External ID field / upsert on Salesforce for portal-created records? | Yes, a portal-UUID External ID field exists or can be added. | If "Salesforce stays as it is" forbids this: a create that times out cannot be retried safely, so we must look it up before retrying, or risk duplicate records. |
| B7 | Does a batch/composite API call count as 1 request against the cap? | **No batching** (conservative). One call per record. | If yes (up to 200 records per call): the 6-hour drain drops from ~51 min to about a minute. |
| B8 | Is the 100 rps quota shared with other integrations? | We get the full 100 and run at **80**. | If shared, we run at whatever share we are given, and the drain time scales up by that ratio. |
| B9 | How are webhooks authenticated? | HMAC signature with a shared secret, plus a timestamp to reject replays. | mTLS or IP allowlist: changes the endpoint check only, not the sync rules. |
| B10 | What happens when Salesforce **rejects** our update (validation rule, e.g. phone format)? | The portal value stays current, the outbox row is marked `failed`, an alert fires, and the record is flagged in the portal. | If Salesforce must be authoritative: we roll the portal value back to the last Salesforce value and record the rejection in history. |
| B11 | Owner field: Salesforce owner is a Salesforce user ID. Do portal users exist in Salesforce? | A mapping table from portal user to Salesforce user. Unmapped owner changes are rejected at the portal. | If owner is never edited from the portal: owner becomes read-only in the portal (one-way field). |
| B12 | Can Salesforce automation (triggers, workflow rules) change a field after our update? | Yes: any change we did not send is treated as a normal Salesforce edit. | No impact on rules; noted so nobody treats it as an echo. |
| B13 | Can a portal user create a contact whose customer has not yet synced to Salesforce? | Yes: the contact's outbound create waits until the customer's Salesforce ID exists. | If not allowed: the portal blocks it and the dependency ordering can be dropped. |
