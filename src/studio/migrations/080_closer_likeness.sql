-- First frames drawn by the stronger image model, for a closer likeness (owner decision, 2026-12-20).
--
-- The saved studio settings name every model, so a new default alone would change nothing. Only the old
-- default is moved on: a model picked in the console stays. Runs once, so the console can still go back.
UPDATE platform_settings
SET value = jsonb_set(value, '{models,keyframe}', (value->'models'->'keyframe') || jsonb_build_object(
      'endpoint', 'fal-ai/nano-banana-pro/edit',
      'extra', coalesce(value->'models'->'keyframe'->'extra', '{}'::jsonb) || '{"resolution":"2K"}'::jsonb)),
    updated_at = now()
WHERE key = 'studio' AND value->'models'->'keyframe'->>'endpoint' = 'fal-ai/nano-banana/edit';
