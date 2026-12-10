-- Range export, auto transitions, camera moves, lyric placement (2026-12-10).
--
-- 1. mv_clips grows from "1-3 whole scenes" into the export room: any stretch of the timeline between
--    the start / end markers (storyboard, shoot or master), rendered with the artist's export settings
--    (name, size, aspect / screen, frame rate, quality, lyrics…), with live telemetry and a stop button.
--      range_from / range_to  seconds on the video timeline (null: a scene teaser, as before)
--      settings               the export settings (rangeExport.ts exportSettingsSchema)
--      telemetry              live render detail: stages with their times, encode speed, ETA
--      source_stage           where it was started from (STORYBOARD / SHOOT / MASTER)
--      cancel_requested       the artist pressed Stop
--    status gains CANCELED.
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS range_from numeric(9, 3);
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS range_to numeric(9, 3);
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS telemetry jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS source_stage varchar(12);
ALTER TABLE mv_clips ADD COLUMN IF NOT EXISTS cancel_requested boolean NOT NULL DEFAULT false;
ALTER TABLE mv_clips DROP CONSTRAINT IF EXISTS mv_clips_status_check;
ALTER TABLE mv_clips ADD CONSTRAINT mv_clips_status_check CHECK (status IN ('QUEUED', 'RENDERING', 'READY', 'FAILED', 'CANCELED'));

-- 2. Where the lyrics sit on the picture when the artist dragged them there ({x, y}: the centre of
--    the line as fractions of the frame). The whole video's, and a scene's own (wins over the video's).
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS lyric_place jsonb;
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS lyric_place jsonb;

-- 3. The last "auto transitions" run: its report (why each cut got what it got) and what every scene
--    had before it, so one click puts it all back.
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS auto_transitions jsonb;
