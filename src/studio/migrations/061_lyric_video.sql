-- Lyrics video (be/src/musicvideo/lyricVideo.ts): an optional stage that turns the song into an
-- animated lyric video (3D backgrounds + lyrics in sync, rendered in the browser, audio added on the
-- server). { status: NONE | DRAFT | RENDERED | SKIPPED, plan, output: { key, thumbKey, durationSec,
-- sizeBytes, width, height, renderedAt }, skippedAt, updatedAt }. The lyrics themselves stay in
-- mv_projects.lyrics: one source of truth for the whole project.
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS lyric_video jsonb;
