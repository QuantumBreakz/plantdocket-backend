-- F03 resumable upload sessions, the F04 scan-job handoff, and the Transfer audit outbox.

CREATE TABLE upload_sessions (
  id                     uuid PRIMARY KEY,
  workspace_id           uuid NOT NULL,
  principal_id           uuid NOT NULL,
  idempotency_key        text NOT NULL,
  request_fingerprint    text NOT NULL,
  target                 jsonb NOT NULL,
  byte_size              bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 500000000),
  sha256                 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  part_size              integer NOT NULL,
  part_count             integer NOT NULL CHECK (part_count BETWEEN 1 AND 10000),
  staging_key            text NOT NULL UNIQUE,
  candidate_id           uuid UNIQUE,
  document_id            uuid,
  provider_upload_id     text,
  state                  text NOT NULL CHECK (state IN ('initiating', 'receiving', 'finalizing', 'scan_pending', 'canceled', 'expired', 'rejected')),
  state_reason           text,
  completion_fingerprint text,
  -- Library has been told the outcome (received or released). The sweeper retries until true.
  library_synced         boolean NOT NULL DEFAULT false,
  expires_at             timestamptz NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, principal_id, idempotency_key)
);
CREATE INDEX upload_sessions_open ON upload_sessions (expires_at) WHERE state IN ('initiating', 'receiving');
CREATE INDEX upload_sessions_unsynced ON upload_sessions (updated_at) WHERE NOT library_synced;

-- One scan job per candidate, committed with the verified staging observation (F03 FR3).
-- The worker (F04) leases these; until then they wait in 'queued'.
CREATE TABLE scan_jobs (
  candidate_id   uuid PRIMARY KEY,
  upload_id      uuid NOT NULL UNIQUE REFERENCES upload_sessions (id),
  workspace_id   uuid NOT NULL,
  staging_key    text NOT NULL,
  byte_size      bigint NOT NULL,
  sha256         text NOT NULL,
  state          text NOT NULL DEFAULT 'queued',
  attempt        integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox_counter (stream text PRIMARY KEY, last_seq bigint NOT NULL);
INSERT INTO outbox_counter VALUES ('transfer', 0);

CREATE TABLE outbox (
  seq            bigint PRIMARY KEY,
  event_id       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  schema_version integer NOT NULL DEFAULT 1,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  workspace_id   uuid,
  actor_type     text NOT NULL CHECK (actor_type IN ('employee', 'operator', 'service')),
  actor_id       text,
  action         text NOT NULL,
  decision       text NOT NULL DEFAULT 'allowed',
  request_id     text,
  entity         jsonb NOT NULL DEFAULT '{}',
  dispatched_at  timestamptz
);
CREATE INDEX outbox_undispatched ON outbox (seq) WHERE dispatched_at IS NULL;
