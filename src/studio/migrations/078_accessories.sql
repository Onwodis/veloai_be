-- Accessories: what a user adds to the app's own catalogue (cars, wears, jewellery, set pieces…, src/accessories).
--   accessories   one row per item, visible only to the user who made it, usable in all their projects.
--                 Scripts and looks name it (@Name); its description is what the film engine reads.
CREATE TABLE IF NOT EXISTS accessories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tab         varchar(24) NOT NULL,
  name        varchar(60) NOT NULL,
  description varchar(400) NOT NULL,
  finishes    jsonb NOT NULL DEFAULT '[]'::jsonb,
  fit         varchar(8) NOT NULL DEFAULT 'any' CHECK (fit IN ('women', 'men', 'any')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- Scripts call an item by its name: one of each per user.
CREATE UNIQUE INDEX IF NOT EXISTS accessories_owner_name_idx ON accessories (owner_id, lower(name));
