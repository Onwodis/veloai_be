-- Craft library (be/src/studio/craft.ts): short notes on how good music videos are made (genres, song
-- structure, camera and cutting, places, story themes). The director retrieves the few that match a
-- project (genre, mood, vision, place, lyrics) with Postgres full-text search and plans with them,
-- so its choices rest on stated craft instead of guesses. The notes live in code and are upserted
-- at boot (syncCraftLibrary); `source = 'code'` rows are managed there, others are kept.
CREATE TABLE IF NOT EXISTS craft_notes (
  id          varchar(80) PRIMARY KEY,
  topic       varchar(24) NOT NULL,
  title       varchar(160) NOT NULL,
  tags        varchar(400) NOT NULL DEFAULT '',
  body        text NOT NULL,
  source      varchar(16) NOT NULL DEFAULT 'code',
  search      tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('english', coalesce(title, '') || ' ' || coalesce(tags, '')), 'A') ||
                setweight(to_tsvector('english', coalesce(body, '')), 'B')
              ) STORED,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS craft_notes_search_idx ON craft_notes USING gin (search);
