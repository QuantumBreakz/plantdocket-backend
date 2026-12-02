-- F04 draft registration and holds, F05 version history / restore / trash / purge,
-- F06 download authorization inputs.

ALTER TABLE revisions DROP CONSTRAINT revisions_state_check;
ALTER TABLE revisions ADD CONSTRAINT revisions_state_check CHECK (state IN (
  'reserved', 'pending_registration', 'released', 'held',
  'draft', 'in_review', 'returned', 'effective', 'superseded'));

ALTER TABLE revisions
  ADD COLUMN restored_from_revision_id uuid REFERENCES revisions (id),
  ADD COLUMN hold_reason    text,
  ADD COLUMN scan           jsonb,          -- engine, signature version/time, policy, verdict
  ADD COLUMN registered_at  timestamptz;

-- Trash: hides the document, releases its name claim and bumps the share generation
-- so earlier guest grants never revive (F05 FR3, F07).
ALTER TABLE nodes DROP CONSTRAINT nodes_state_check;
ALTER TABLE nodes ADD CONSTRAINT nodes_state_check CHECK (state IN ('active', 'pending', 'trashed', 'purged'));
ALTER TABLE nodes
  ADD COLUMN share_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN trashed_at       timestamptz,
  ADD COLUMN trashed_by       uuid REFERENCES principals (id);
-- Trashed and purged entries release their name claim.
DROP INDEX nodes_name_claim;
CREATE UNIQUE INDEX nodes_name_claim ON nodes (parent_id, name_key) WHERE state IN ('active', 'pending');
DROP INDEX nodes_children;
CREATE INDEX nodes_children ON nodes (parent_id, name_key, id) WHERE state IN ('active', 'pending');
CREATE INDEX nodes_trash ON nodes (workspace_id, trashed_at) WHERE kind = 'document' AND state = 'trashed';

ALTER TABLE workspaces ADD COLUMN trash_retention_days integer NOT NULL DEFAULT 30 CHECK (trash_retention_days >= 0);

-- Purge: an exact stored object becomes eligible only when no live revision references it
-- (F05-A04, A06). Transfer claims intents, deletes the object and confirms.
CREATE TABLE purge_intents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces (id),
  document_id   uuid NOT NULL REFERENCES nodes (id),
  object_key    text NOT NULL UNIQUE,
  state         text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed', 'done')),
  claimed_until timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz
);
CREATE INDEX purge_intents_open ON purge_intents (created_at) WHERE state <> 'done';
