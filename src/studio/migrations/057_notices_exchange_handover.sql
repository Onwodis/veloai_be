-- 1. In-app notices (be/src/notices): shown to the user once, on their next visit, as an alert.
--    Tokens the team added or removed, projects offered to them, copies / transfers finished.
CREATE TABLE IF NOT EXISTS user_notices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        varchar(32) NOT NULL,
  title       varchar(200) NOT NULL,
  body        varchar(2000) NOT NULL DEFAULT '',
  link        varchar(500),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  seen_at     timestamptz
);
CREATE INDEX IF NOT EXISTS user_notices_unseen_idx ON user_notices (user_id, created_at DESC) WHERE seen_at IS NULL;
CREATE INDEX IF NOT EXISTS user_notices_user_idx ON user_notices (user_id, created_at DESC);

-- 2. Exchange IDs (be/src/exchange): each user's own receiving ID. They share it so someone can send
--    them a project (a copy, or the ownership) or a character. Rotating makes a new ID at once; the
--    old one stops working (offers already sent stay: they were addressed to the person, not the ID).
CREATE TABLE IF NOT EXISTS user_exchange_ids (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code        varchar(32) NOT NULL UNIQUE,
  rotations   integer NOT NULL DEFAULT 0,
  rotated_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- 3. Project hand-overs (be/src/handover). Nothing moves until the recipient accepts.
--      COPY      the recipient gets their own full copy; the sender keeps theirs
--                (to_user_id = from_user_id: "Duplicate", runs at once)
--      TRANSFER  the recipient gets the project; the sender's is deleted once the copy is complete
--    plan = the id map and file list, fixed when the copy starts, so a retry makes the same copy.
CREATE TABLE IF NOT EXISTS project_offers (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  varchar(10) NOT NULL CHECK (kind IN ('COPY', 'TRANSFER')),
  project_id            uuid REFERENCES studio_projects(id) ON DELETE SET NULL,
  project_title         varchar(160) NOT NULL,
  project_kind          varchar(16) NOT NULL,
  from_user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_workspace_id     uuid NOT NULL,
  to_user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message               varchar(500) NOT NULL DEFAULT '',
  include_likeness      boolean NOT NULL DEFAULT false,
  size_bytes            bigint NOT NULL DEFAULT 0,
  status                varchar(10) NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'ACCEPTED', 'RUNNING', 'DONE', 'FAILED', 'DECLINED', 'CANCELED', 'EXPIRED')),
  target_workspace_id   uuid,
  new_project_id        uuid,
  plan                  jsonb,
  progress              jsonb NOT NULL DEFAULT '{}'::jsonb,
  error                 varchar(1000),
  expires_at            timestamptz NOT NULL DEFAULT now() + interval '7 days',
  decided_at            timestamptz,
  finished_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_offers_to_idx ON project_offers (to_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS project_offers_from_idx ON project_offers (from_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS project_offers_open_idx ON project_offers (project_id) WHERE status IN ('PENDING', 'ACCEPTED', 'RUNNING');
-- At most one open transfer per project.
CREATE UNIQUE INDEX IF NOT EXISTS project_offers_one_transfer ON project_offers (project_id)
  WHERE kind = 'TRANSFER' AND status IN ('PENDING', 'ACCEPTED', 'RUNNING') AND project_id IS NOT NULL;
