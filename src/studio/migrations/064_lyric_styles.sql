-- Lyrics on the music video (be/src/musicvideo/lyricStyles.ts): the words sung in each scene are
-- burned over it at mastering, timed to the song, in a style per scene or for the whole video.
--   mv_projects.subtitles     on by default for new projects (existing projects keep their choice)
--   mv_projects.lyric_style   the whole video's style; 'auto' = the director's choice per scene
--   studio_scenes.lyric_style the scene's own style (null = the project's)
ALTER TABLE mv_projects ALTER COLUMN subtitles SET DEFAULT true;
ALTER TABLE mv_projects ADD COLUMN IF NOT EXISTS lyric_style varchar(16) NOT NULL DEFAULT 'auto';
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS lyric_style varchar(16);
