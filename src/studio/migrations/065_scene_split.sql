-- One scene = one shot (be/src/musicvideo/shotSplit.ts): the director's advice that a scene's
-- script needs more than one shot, its proposed split, or the artist's choice to keep it as one.
-- Tied to the script it was made for; editing the script makes old advice stop applying.
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS split jsonb;
