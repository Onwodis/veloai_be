-- Performance capture (be/src/musicvideo/capture.ts): the lead singer records their face singing the
-- whole song, part by part, on an emailed link (30 minutes, one active link at a time). Every part is
-- checked (in time with the words, face, light, mouth), the director reviews the whole session and
-- either approves it or sends a new link for the parts to redo (the old link stops working).
-- Approved, it guides the singing shots: the character gets singing stills and how they sing
-- (mv_characters.expression_keys / performance) and a still + note per sung line (mv_characters.capture).
-- Only ever a guide for expression and lip movement: the look on screen comes from the casting photos.
CREATE TABLE IF NOT EXISTS mv_captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  character_id uuid NOT NULL REFERENCES mv_characters(id) ON DELETE CASCADE,
  -- Who started it (emailed when it is approved).
  created_by uuid NOT NULL,
  singer_name varchar(120) NOT NULL,
  singer_email varchar(200) NOT NULL,
  message text NOT NULL DEFAULT '',
  -- OPEN (link out) · REVIEWING (the director checks it) · RETAKES (a new link went out) · APPROVED · EXPIRED · CANCELED
  status varchar(12) NOT NULL DEFAULT 'OPEN',
  token varchar(64) UNIQUE,
  expires_at timestamptz,
  -- The parts the current link asks for (the rest are already approved).
  ask_parts integer[] NOT NULL DEFAULT '{}',
  previous_tokens text[] NOT NULL DEFAULT '{}',
  rounds integer NOT NULL DEFAULT 1,
  upload_grants integer NOT NULL DEFAULT 0,
  -- The song the singer sings along to (the original: the lyrics are timed on it).
  song_key text NOT NULL,
  -- The plan: parts of the song with their lines, word timings and the director's coaching.
  parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Per part: the recorded take, its checks and verdict.
  takes jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The director's review of the whole session.
  review jsonb,
  consent_at timestamptz,
  consent_name varchar(120),
  consent_ip varchar(64),
  reviewing_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mv_captures_project_idx ON mv_captures (project_id, created_at DESC);
ALTER TABLE mv_characters ADD COLUMN IF NOT EXISTS capture jsonb;
