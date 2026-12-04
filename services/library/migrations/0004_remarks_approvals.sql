-- F11 document remarks and F12 multi-step revision approval.

-- Append-only remarks. revision_id NULL = document-wide. A correction is a new row linked to the earlier one.
CREATE TABLE remarks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces (id),
  document_id        uuid NOT NULL REFERENCES nodes (id),
  revision_id        uuid REFERENCES revisions (id),
  author_id          uuid NOT NULL REFERENCES principals (id),
  body               text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  corrects_remark_id uuid REFERENCES remarks (id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX remarks_document ON remarks (document_id, created_at, id);

-- Approval templates: immutable versions; each step names a department and its designated approvers.
CREATE TABLE approval_templates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces (id),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_by   uuid NOT NULL REFERENCES principals (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);
CREATE TABLE approval_template_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES approval_templates (id),
  version     integer NOT NULL,
  -- [{ "name": "Engineering", "approvers": ["<principal uuid>", ...] }, ...] in order
  steps       jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 10),
  created_by  uuid NOT NULL REFERENCES principals (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version)
);

-- Routing: a folder (nearest wins) or a document category points at one template version.
CREATE TABLE approval_assignments (
  workspace_id        uuid NOT NULL REFERENCES workspaces (id),
  scope_type          text NOT NULL CHECK (scope_type IN ('folder', 'category')),
  scope_key           text NOT NULL,
  template_version_id uuid NOT NULL REFERENCES approval_template_versions (id),
  revision            integer NOT NULL DEFAULT 1,
  updated_by          uuid NOT NULL REFERENCES principals (id),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, scope_type, scope_key)
);

-- One submission of one exact revision, bound to a snapshot of its template steps.
CREATE TABLE reviews (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES workspaces (id),
  document_id         uuid NOT NULL REFERENCES nodes (id),
  revision_id         uuid NOT NULL REFERENCES revisions (id),
  sha256              text NOT NULL,
  submitter_id        uuid NOT NULL REFERENCES principals (id),
  template_version_id uuid NOT NULL REFERENCES approval_template_versions (id),
  steps               jsonb NOT NULL,
  starting_effective_revision_id uuid REFERENCES revisions (id),
  state               text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'approved', 'returned', 'canceled')),
  current_step        integer NOT NULL DEFAULT 1,
  record_version      integer NOT NULL DEFAULT 1,
  step_activated_at   timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  closed_at           timestamptz,
  cancel_reason       text
);
CREATE UNIQUE INDEX reviews_one_active ON reviews (document_id) WHERE state = 'active';
CREATE INDEX reviews_queue ON reviews (workspace_id, step_activated_at, id) WHERE state = 'active';
CREATE INDEX reviews_document ON reviews (document_id, created_at);

CREATE TABLE review_decisions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id   uuid NOT NULL REFERENCES reviews (id),
  step        integer NOT NULL,
  step_name   text NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('approve', 'return')),
  note        text CHECK (note IS NULL OR length(note) <= 4000),
  actor_id    uuid NOT NULL REFERENCES principals (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (review_id, step)
);
