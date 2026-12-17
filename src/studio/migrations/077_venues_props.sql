-- Venues & props (music video): the places and the objects of the video, made once and reused.
--   mv_sets                one row per venue (a place) or prop (an object): its name, how it looks
--                          (description), its picture (made from the description, or the creator's
--                          own photo) and when the creator approved it. Scenes pick a venue; scripts
--                          name venues and props with @Name.
--   studio_scenes.venue_id the venue a scene is shot at (its picture is the location reference)
--   mv_projects.stage      the optional VENUES stage, after CHARACTERS
CREATE TABLE IF NOT EXISTS mv_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  kind varchar(8) NOT NULL CHECK (kind IN ('VENUE', 'PROP')),
  position int NOT NULL DEFAULT 0,
  name varchar(80) NOT NULL,
  description text NOT NULL DEFAULT '',
  photo_asset_id uuid REFERENCES studio_assets(id) ON DELETE SET NULL,
  -- The picture was made by the image model (false: the creator's own photo).
  generated boolean NOT NULL DEFAULT false,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mv_sets_project_idx ON mv_sets (project_id, kind, position);

ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS venue_id uuid REFERENCES mv_sets(id) ON DELETE SET NULL;

ALTER TABLE mv_projects DROP CONSTRAINT IF EXISTS mv_projects_stage_check;
ALTER TABLE mv_projects ADD CONSTRAINT mv_projects_stage_check
  CHECK (stage IN ('SONG', 'SOUND', 'CHARACTERS', 'VENUES', 'SCENES', 'DISCUSSION', 'STORYBOARD', 'SHOOT', 'MASTER'));
