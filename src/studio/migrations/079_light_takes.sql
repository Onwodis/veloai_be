-- A light copy of each picked take, for storyboard playback (2026-12-20).
--
-- Takes are master files: 1080p at 18-56 Mbit/s, up to 39 MB for 5 seconds. The storyboard played them
-- as they are, several at once. light_key names a 720p copy beside the take (studio/lightTakes.ts), valid
-- only while it belongs to the take's current video. Exports never use it.
ALTER TABLE studio_takes ADD COLUMN IF NOT EXISTS light_key text;
