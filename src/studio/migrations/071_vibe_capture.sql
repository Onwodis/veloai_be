-- Vibe capture (be/src/musicvideo/vibe.ts): beside the lip-sync capture, any cast member records
-- themselves moving to the whole song, full body, on the same kind of emailed link, part by part,
-- each part checked on the spot (body in frame, moving with the music). Approved, the character
-- gets how they move (per part of the song), their body readings (height they give, frame and
-- proportions measured from the video) and the recordings themselves, synced to the song: each
-- scene is given the slice of the recording at its own moment as a motion reference.
--
--   mv_captures.kind     SING (lip sync, the default) or VIBE
--   mv_captures.body     what the person told the page about their body (height in cm)
--   mv_characters.vibe   the approved vibe: parts (recording key, song span, offset), moves, body
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS kind varchar(8) NOT NULL DEFAULT 'SING';
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS body jsonb;
CREATE INDEX IF NOT EXISTS mv_captures_character_kind_idx ON mv_captures (character_id, kind, created_at DESC);
ALTER TABLE mv_characters ADD COLUMN IF NOT EXISTS vibe jsonb;
