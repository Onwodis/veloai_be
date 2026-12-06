-- Engaged time (be/src/analytics/engagement.ts): the minutes a person really works in the app, per
-- day and hour (their own clock), per area of the app and per project. The page counts a second
-- only while it is on screen and the person touched, typed or scrolled in the last minute (a tab
-- left open counts nothing), and sends what it counted every couple of minutes: one upsert per
-- slice, never one row per request.
--
-- project_id is the all-zero id when the time is not in a project. No foreign key on purpose: the
-- row is the person's own history, it outlives a deleted project, and project copies never take it
-- (handover/clone.ts only looks at tables that reference projects).
CREATE TABLE IF NOT EXISTS user_engagement (
  user_id     uuid NOT NULL,
  day         date NOT NULL,
  hour        smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  area        varchar(32) NOT NULL,
  project_id  uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  seconds     integer NOT NULL DEFAULT 0,
  -- Interactions (taps, keys, scrolls) in those seconds: how intense the work was.
  actions     integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, day, hour, area, project_id)
);
CREATE INDEX IF NOT EXISTS user_engagement_project_idx ON user_engagement (project_id, day) WHERE project_id <> '00000000-0000-0000-0000-000000000000';
CREATE INDEX IF NOT EXISTS user_engagement_day_idx ON user_engagement (day);
