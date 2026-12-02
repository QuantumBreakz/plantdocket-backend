-- F04 leased scan jobs and F06 download authorizations.
--   queued -> scanning -> clean_copy_verified -> draft_recorded
--                 |-> retry_wait (transient, bounded)      '-> held (unsafe, unreadable, stale, denied)

ALTER TABLE scan_jobs
  ADD COLUMN lease_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN lease_owner      text,
  ADD COLUMN lease_until      timestamptz,
  ADD COLUMN next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN clean_key        text UNIQUE,
  ADD COLUMN verdict          jsonb,
  ADD COLUMN hold_reason      text,
  ADD COLUMN updated_at       timestamptz NOT NULL DEFAULT now();
ALTER TABLE scan_jobs ADD CONSTRAINT scan_jobs_state_check
  CHECK (state IN ('queued', 'scanning', 'retry_wait', 'clean_copy_verified', 'draft_recorded', 'held'));
CREATE INDEX scan_jobs_ready ON scan_jobs (next_attempt_at)
  WHERE state IN ('queued', 'retry_wait', 'scanning', 'clean_copy_verified');

-- Issuance of a short-lived download capability, recorded before the URL is returned.
-- Records authorization, never proof of delivery (F06 FR3).
CREATE TABLE download_authorizations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  principal_id  uuid NOT NULL,
  file_id       uuid NOT NULL,
  version_id    uuid NOT NULL,
  request_id    text,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX download_authorizations_version ON download_authorizations (version_id, created_at);
