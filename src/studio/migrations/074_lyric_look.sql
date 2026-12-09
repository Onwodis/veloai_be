-- Lyrics on the music video, styled in full (be/src/musicvideo/lyricStyles.ts LyricLook): font, size,
-- bold, italic, capitals, spacing, colours, outline, shadow, glow, band, position, alignment, tilt,
-- how the words follow the singing and how each line comes and goes.
--   mv_projects.lyric_look     the whole video's look (null = the preset in lyric_style, or the
--                              director's pick when that is 'auto')
--   studio_scenes.lyric_look   a scene's own look (null = its preset, else the video's)
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS lyric_look jsonb;
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS lyric_look jsonb;
