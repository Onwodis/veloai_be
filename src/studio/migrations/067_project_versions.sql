-- Versions of a music video (musicvideo/versions.ts): an animated (anime, 3D, comic, clay) version is a
-- copy of the project that points back at the original, so every version is listed together and the
-- original is always one click away. version_of is the ORIGINAL (a version of a version points at the
-- same original); it is cleared if the original is ever purged.
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS version_of uuid REFERENCES studio_projects(id) ON DELETE SET NULL;
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS version_label varchar(60);
CREATE INDEX IF NOT EXISTS studio_projects_version_of_idx ON studio_projects (version_of) WHERE version_of IS NOT NULL;

-- The visual style the storyboard was written for: Auto Director rewrites it (paid, and every filmed
-- shot goes) only when there is none or the style changed since, never on a plain re-run.
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS storyboard_style varchar(20);
UPDATE mv_projects m SET storyboard_style = m.visual_style
WHERE m.storyboard_style IS NULL AND EXISTS (SELECT 1 FROM studio_scenes s WHERE s.project_id = m.project_id);

-- Every backup says what it kept: the last thing done on the project and when (backup/service.ts,
-- contributions/actionMessage.ts), like a push message. Older backups have none.
ALTER TABLE project_backups ADD COLUMN IF NOT EXISTS message text NOT NULL DEFAULT '';
