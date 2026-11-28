-- Target Postgres schema, from design §4, with the additions listed below.
-- The demo uses src/store.ts (a JSON-backed stand-in with the same shape). This file is what it maps to.
--
-- Additions beyond the design text:
--   field_state.sf_shadow_ts : needed to move sf_shadow forward only (design §5 step 5 "if newer than the shadow")
--   outbox.status 'inflight' : claimed by the worker and not yet confirmed. Keeps FIFO per record and lets
--                              the worker hold a claimed call while a new edit creates a new pending row.
--   record_map.flagged       : last Salesforce rejection, shown on the record in the portal (B10)

CREATE TABLE record_map (
  portal_id   uuid PRIMARY KEY,
  object_type text NOT NULL CHECK (object_type IN ('Customer', 'Contact')),
  sf_id       text UNIQUE,                 -- NULL until the Salesforce create succeeds
  flagged     text
);

CREATE TABLE field_state (                 -- current value, one row per record per field
  portal_id     uuid NOT NULL REFERENCES record_map (portal_id),
  field         text NOT NULL,
  value         text,
  version_ts    timestamptz NOT NULL,      -- occurredAt (Salesforce) or commit time (portal)
  version_src   text NOT NULL CHECK (version_src IN ('sf', 'portal')),
  version_id    text NOT NULL,             -- eventId or portal edit id (tie-break)
  actor         text NOT NULL,
  sf_shadow     text,                      -- last value known to be in Salesforce
  sf_shadow_ts  timestamptz,
  PRIMARY KEY (portal_id, field)
);

CREATE TABLE field_history (               -- append-only
  id            bigserial PRIMARY KEY,
  portal_id     uuid NOT NULL,
  field         text NOT NULL,
  value         text,
  version_ts    timestamptz NOT NULL,
  version_src   text NOT NULL,
  version_id    text NOT NULL,
  actor         text NOT NULL,
  became_current boolean NOT NULL,         -- false = arrived late or lost a conflict; still kept
  recorded_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE processed_events (            -- dedupe and raw log
  event_id    text PRIMARY KEY,            -- ON CONFLICT DO NOTHING is the dedupe (design §5 step 2)
  received_at timestamptz NOT NULL DEFAULT now(),
  outcome     text CHECK (outcome IN ('applied', 'duplicate', 'echo', 'stale')),
  payload     jsonb                        -- raw webhook; retention 30 days (B2)
);

CREATE TABLE outbox (                      -- pending calls to Salesforce; survives restarts
  id              bigserial PRIMARY KEY,
  portal_id       uuid NOT NULL,
  op              text NOT NULL CHECK (op IN ('create', 'update')),
  fields          text[] NOT NULL,         -- which fields to push (values read at send time)
  status          text NOT NULL CHECK (status IN ('pending', 'inflight', 'done', 'failed')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
-- At most one pending row per record (coalescing, design §4)
CREATE UNIQUE INDEX one_pending_per_record ON outbox (portal_id) WHERE status = 'pending';

CREATE TABLE sync_cursor (                 -- start time of the last completed reconcile, per object type.
  name text PRIMARY KEY,                   -- Only reconciliation moves it. Webhooks do not (review fix).
  ts   timestamptz NOT NULL
);

CREATE TABLE pushed_values (               -- what our last call sent per field. The echo check reads it,
  portal_id uuid NOT NULL,                 -- so an echo of an in-flight call is recognised (review fix).
  field     text NOT NULL,
  value     text,
  sent_at   timestamptz NOT NULL,
  PRIMARY KEY (portal_id, field)
);
