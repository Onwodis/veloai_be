-- Venue, look and costume ideas on every scene card (2026-12-20).
--
--   ideas    what was offered for the scene (musicvideo/ideasPlan.ts SceneIdeas), the first of each kind being
--            the director's pick
--   setting  what the artist's pick adds to this one scene: { touch, light }. The venue itself is never
--            changed by a scene, so it stays the same place in every shot there
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS ideas jsonb;
ALTER TABLE studio_scenes ADD COLUMN IF NOT EXISTS setting jsonb;
