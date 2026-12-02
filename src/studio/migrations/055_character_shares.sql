-- Character IDs: a cast member shared with another user. Every press of "Character ID" makes a
-- new single-use code; only its SHA-256 hash is stored (the code is shown once). Pasting it
-- clones the character into the other user's project, once. The owner can revoke the clone
-- for 48 hours after it was pasted; after that it belongs to the other project.
CREATE TABLE IF NOT EXISTS mv_character_shares (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash              char(64) NOT NULL UNIQUE,
  -- Last 4 characters of the code, so the owner can tell their IDs apart.
  hint                   varchar(8) NOT NULL,
  character_id           uuid REFERENCES mv_characters(id) ON DELETE SET NULL,
  character_name         varchar(80) NOT NULL,
  source_project_id      uuid REFERENCES studio_projects(id) ON DELETE SET NULL,
  source_workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by             uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  -- An unused ID stops working after this.
  expires_at             timestamptz NOT NULL,
  redeemed_at            timestamptz,
  redeemed_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  redeemed_workspace_id  uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  redeemed_project_id    uuid REFERENCES studio_projects(id) ON DELETE SET NULL,
  clone_character_id     uuid REFERENCES mv_characters(id) ON DELETE SET NULL,
  revoked_at             timestamptz,
  revoked_by             uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS mv_character_shares_character_idx ON mv_character_shares (character_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mv_character_shares_clone_idx ON mv_character_shares (clone_character_id);

ALTER TABLE mv_characters ADD COLUMN IF NOT EXISTS shared_from uuid REFERENCES mv_character_shares(id) ON DELETE SET NULL;
