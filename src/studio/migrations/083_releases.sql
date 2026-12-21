-- Optional signed release forms: a cast member agrees (on a public link, no account) that their
-- likeness, voice and recordings may be used in the music video. What they were sent is frozen in
-- `terms`; the signed PDF, their drawn signature and every step (sent, opened, downloaded, signed)
-- with its time and address are kept.
CREATE TABLE IF NOT EXISTS mv_releases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  workspace_id     uuid NOT NULL,
  character_id     uuid NOT NULL,                          -- no FK: a signed release outlives a removed character
  created_by       uuid NOT NULL,
  person_name      text NOT NULL,
  person_email     text NOT NULL DEFAULT '',
  message          text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'SENT',          -- SENT | SIGNED | CANCELED
  token            text UNIQUE,
  previous_tokens  text[] NOT NULL DEFAULT '{}',
  expires_at       timestamptz,
  terms            jsonb NOT NULL,
  terms_hash       text NOT NULL,
  events           jsonb NOT NULL DEFAULT '[]'::jsonb,
  signed_name      text,
  signed_at        timestamptz,
  signed_ip        text,
  signed_agent     text,
  signed_zone      text,
  signed_local     text,
  signature_key    text,
  signed_key       text,
  signed_hash      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mv_releases_project_idx ON mv_releases (project_id, character_id, created_at DESC);
