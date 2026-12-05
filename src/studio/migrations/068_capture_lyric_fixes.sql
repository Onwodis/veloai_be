-- Performance capture (be/src/musicvideo/capture.ts): the singer can correct a line's words on the
-- recording page. The correction is used for their part straight away and waits for whoever started
-- the capture (in-app notice + email) to apply it to the song's lyrics or dismiss it.
--   [{ id, part, line, before, after, at, status: NEW | APPLIED | DISMISSED, emailed }]
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS lyric_fixes jsonb NOT NULL DEFAULT '[]'::jsonb;
