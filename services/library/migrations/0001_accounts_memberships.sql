-- F01 named accounts and workspace membership, plus the audit outbox (F09 producer side).

CREATE TABLE principals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  email         text NOT NULL CHECK (email = lower(email)),
  status        text NOT NULL CHECK (status IN ('pending', 'active', 'disabled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
-- Login identifier only; the principal ID is the stable identity (F01-A06).
CREATE UNIQUE INDEX principals_email_key ON principals (email);

-- Site-managed credentials. Separate from the principal so SSO installs can skip it.
CREATE TABLE local_accounts (
  principal_id     uuid PRIMARY KEY REFERENCES principals (id),
  password_hash    text,
  failed_attempts  integer NOT NULL DEFAULT 0,
  locked_until     timestamptz
);

-- One-time activation/reset secrets, stored as SHA-256 digests only.
CREATE TABLE account_secrets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id  uuid NOT NULL REFERENCES principals (id),
  purpose       text NOT NULL CHECK (purpose IN ('activation', 'reset')),
  token_sha256  bytea NOT NULL UNIQUE,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_secrets_principal ON account_secrets (principal_id) WHERE used_at IS NULL;

CREATE TABLE workspaces (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  workspace_id  uuid NOT NULL REFERENCES workspaces (id),
  principal_id  uuid NOT NULL REFERENCES principals (id),
  role          text NOT NULL CHECK (role IN ('viewer', 'contributor', 'admin')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, principal_id)
);
CREATE INDEX memberships_principal ON memberships (principal_id);

-- Transactional outbox. `seq` comes from a counter row updated in the same
-- transaction, so a rolled-back change never leaves a gap (F09-A07).
-- ponytail: single producer stream serializes all audited writes; split per
-- workspace if write contention ever shows up.
CREATE TABLE outbox_counter (stream text PRIMARY KEY, last_seq bigint NOT NULL);
INSERT INTO outbox_counter VALUES ('library', 0);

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
