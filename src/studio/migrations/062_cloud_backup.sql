-- Cloud backup for local-first projects (be/src/backup/service.ts).
--
-- Projects are worked on the device first: the browser keeps an encrypted copy of every file it
-- plays, so playback and editing don't wait on the cloud. A backup keeps the project's useful
-- files in the cloud as a restore point (paid by the new data it keeps), and pushing or sharing a
-- project needs one: the people it goes to rely on the cloud copy.
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS backup_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS backup_at timestamptz;

CREATE TABLE IF NOT EXISTS project_backups (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  files        integer NOT NULL CHECK (files >= 0),
  bytes        bigint NOT NULL CHECK (bytes >= 0),
  -- Useful data this backup kept that the one before didn't (what it was charged for).
  bytes_new    bigint NOT NULL CHECK (bytes_new >= 0),
  tokens       integer NOT NULL DEFAULT 0 CHECK (tokens >= 0),
  -- The useful files kept: [{ "k": key, "b": bytes }].
  manifest     jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS project_backups_project_idx ON project_backups (project_id, created_at DESC);

-- Projects made before local-first already live in the cloud, and may be pushed or shared: they
-- count as backed up as of now (no charge). New projects start on the device, backup off.
UPDATE studio_projects SET backup_enabled = true, backup_at = now() WHERE backup_at IS NULL;
