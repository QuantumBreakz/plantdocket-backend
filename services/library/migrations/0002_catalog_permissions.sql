-- F02 catalog (folders + documents in one namespace), F08 folder permissions,
-- revisions (filled by F03/F04/F12), quota, and idempotency keys.

ALTER TABLE workspaces
  ADD COLUMN root_folder_id uuid,
  ADD COLUMN quota_bytes bigint NOT NULL DEFAULT 200000000000 CHECK (quota_bytes >= 0),
  ADD COLUMN charged_bytes bigint NOT NULL DEFAULT 0 CHECK (charged_bytes >= 0);

-- Folders and documents. Siblings share one normalized namespace, including
-- pending new-file claims (F02 "shared name claims"). Trash releases the claim.
CREATE TABLE nodes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces (id),
  parent_id       uuid REFERENCES nodes (id),
  kind            text NOT NULL CHECK (kind IN ('folder', 'document')),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  name_key        text NOT NULL,
  -- root-first ancestor IDs; folders do not move in the MVP, so this never changes.
  ancestors       uuid[] NOT NULL DEFAULT '{}',
  record_version  integer NOT NULL DEFAULT 1,
  state           text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'pending', 'trashed')),
  -- folders
  restricted      boolean NOT NULL DEFAULT false,
  policy_revision integer NOT NULL DEFAULT 0,
  -- documents
  category        text,
  site_reference  text,
  effective_revision_id uuid,
  created_by      uuid REFERENCES principals (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((parent_id IS NULL) = (kind = 'folder' AND cardinality(ancestors) = 0))
);
CREATE UNIQUE INDEX nodes_one_root ON nodes (workspace_id) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX nodes_name_claim ON nodes (parent_id, name_key) WHERE state <> 'trashed';
CREATE INDEX nodes_children ON nodes (parent_id, name_key, id) WHERE state <> 'trashed';
CREATE INDEX nodes_folders ON nodes (workspace_id) WHERE kind = 'folder' AND state <> 'trashed';
CREATE INDEX nodes_search ON nodes (workspace_id, name_key, id)
  WHERE kind = 'document' AND state = 'active' AND effective_revision_id IS NOT NULL;

ALTER TABLE workspaces ADD CONSTRAINT workspaces_root_fk FOREIGN KEY (root_folder_id) REFERENCES nodes (id);

-- Local folder grants. 'none' is an explicit empty entry that removes an inherited grant.
CREATE TABLE folder_grants (
  folder_id     uuid NOT NULL REFERENCES nodes (id),
  principal_id  uuid NOT NULL REFERENCES principals (id),
  role          text NOT NULL CHECK (role IN ('none', 'viewer', 'contributor')),
  PRIMARY KEY (folder_id, principal_id)
);
CREATE INDEX folder_grants_principal ON folder_grants (principal_id);

-- Immutable document revisions. Rows are created at upload reservation (F03) and
-- advance through scan (F04) and approval (F12). Bytes never change once recorded.
CREATE TABLE revisions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspaces (id),
  document_id    uuid NOT NULL REFERENCES nodes (id),
  number         integer,
  state          text NOT NULL CHECK (state IN (
                   'reserved', 'pending_registration', 'released',
                   'draft', 'in_review', 'returned', 'effective', 'superseded')),
  byte_size      bigint NOT NULL CHECK (byte_size BETWEEN 1 AND 500000000),
  sha256         text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  media_type     text,
  object_key     text,
  author_id      uuid NOT NULL REFERENCES principals (id),
  -- upload reservation (F03): one candidate per upload ID
  upload_id      uuid UNIQUE,
  reserved_until timestamptz,
  expected_effective_revision_id uuid,
  approved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, number)
);
CREATE INDEX revisions_document ON revisions (document_id);
CREATE INDEX revisions_reserved ON revisions (workspace_id) WHERE state IN ('reserved', 'pending_registration');
ALTER TABLE nodes ADD CONSTRAINT nodes_effective_fk FOREIGN KEY (effective_revision_id) REFERENCES revisions (id);

-- Idempotency (00-service-contracts): key scoped to installation/workspace/actor/operation.
CREATE TABLE idempotency_keys (
  scope        text NOT NULL,
  key          text NOT NULL,
  fingerprint  text NOT NULL,
  response     jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- Backfill a root folder for workspaces created before this migration.
WITH roots AS (
  INSERT INTO nodes (workspace_id, kind, name, name_key)
  SELECT id, 'folder', name, lower(name) FROM workspaces
  RETURNING id, workspace_id
)
UPDATE workspaces w SET root_folder_id = roots.id FROM roots WHERE roots.workspace_id = w.id;
