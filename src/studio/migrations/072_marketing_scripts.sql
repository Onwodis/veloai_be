-- Script room (be/src/marketing/scripts.ts): the super admin writes, or works out with the bot, the
-- script behind the platform's own marketing before anything is made.
--
--   kind        FLYER (a background brief + 1-3 word variants, made as Meta flyer sets)
--               PROMO (a short promo video: hook, scenes, voice-over, end card)
--   script      the current script (edited by the admin or revised by the bot)
--   summary     the running summary of the talk { agreed[], open[], next }
--   chat        the talk [{ role ADMIN | BOT, content, at, revised? }] (the last 60)
--   production  what producing made: flyer set ids, or the promo's scene clips (creations) and
--               the finished video (a marketing_assets VIDEO)
CREATE TABLE IF NOT EXISTS marketing_scripts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          varchar(8) NOT NULL CHECK (kind IN ('FLYER', 'PROMO')),
  title         varchar(160) NOT NULL,
  brief         text NOT NULL DEFAULT '',
  target_sec    smallint,
  script        jsonb,
  summary       jsonb,
  chat          jsonb NOT NULL DEFAULT '[]'::jsonb,
  production    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        varchar(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PRODUCING', 'READY', 'FAILED')),
  error         varchar(600),
  created_by_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_scripts_updated_idx ON marketing_scripts (updated_at DESC);
