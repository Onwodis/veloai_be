-- Project tools (be/src/projects): the ⋯ menu's overview, notes and exported files.
--
-- Short notes on a project: reminders, ideas, what to do next. Seen by everyone who can open the
-- project; removed by their author (or the workspace owner). Not copied with a project
-- (handover/clone.ts: LEFT_OUT).
CREATE TABLE IF NOT EXISTS project_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL,
  text        varchar(500) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_notes_project_idx ON project_notes (project_id, created_at DESC);

-- Exported files a person has seen or downloaded (by the file's storage key: every new export has
-- a new key). An export nobody has seen yet is announced when they next open the project.
-- Not copied with a project (LEFT_OUT).
CREATE TABLE IF NOT EXISTS project_export_seen (
  project_id  uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  file_key    varchar(600) NOT NULL,
  downloaded  boolean NOT NULL DEFAULT false,
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id, file_key)
);

-- The tags written into the film's MP4 (title, artist, album, genre, date, copyright, ISRC, note,
-- file name), editable from Exported files. The lyric video keeps its own in mv_projects.lyric_video.
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS output_details jsonb;
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS details jsonb;
