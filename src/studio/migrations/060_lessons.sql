-- Lessons (be/src/studio/lessons.ts): what went wrong in generated videos, kept as short corrections
-- the next prompts carry, so the same mistake is not made again.
--   PROJECT  learned in one project (its own videos' reviews); used in that project
--   GLOBAL   the same lesson seen in 3+ projects; used everywhere
-- Written only by the reviewer (one upsert per issue, deduplicated by fingerprint), read only by
-- prompt builders: a lesson never starts a generation. "Keep it anyway" counts as a false alarm
-- (dismissed); lessons that are mostly false alarms are retired. fixed = a fix that then passed.
CREATE TABLE IF NOT EXISTS studio_lessons (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope         varchar(8) NOT NULL CHECK (scope IN ('PROJECT', 'GLOBAL')),
  project_id    uuid REFERENCES studio_projects(id) ON DELETE CASCADE,
  kind          varchar(16) NOT NULL,
  -- performance (lip-synced) · kinetic (camera-led) · story · any
  family        varchar(12) NOT NULL DEFAULT 'any',
  fingerprint   varchar(40) NOT NULL,
  lesson        varchar(240) NOT NULL,
  seen          integer NOT NULL DEFAULT 1,
  projects      integer NOT NULL DEFAULT 1,
  dismissed     integer NOT NULL DEFAULT 0,
  fixed         integer NOT NULL DEFAULT 0,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  retired_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'PROJECT') = (project_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS studio_lessons_project_unique ON studio_lessons (project_id, fingerprint) WHERE scope = 'PROJECT';
CREATE UNIQUE INDEX IF NOT EXISTS studio_lessons_global_unique ON studio_lessons (fingerprint) WHERE scope = 'GLOBAL';
CREATE INDEX IF NOT EXISTS studio_lessons_active_idx ON studio_lessons (scope, project_id) WHERE retired_at IS NULL;
