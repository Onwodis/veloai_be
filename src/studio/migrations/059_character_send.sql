-- A character can be sent straight to someone's exchange ID (be/src/exchange) instead of passing a
-- code around: it waits in their hand-overs inbox and they load it into a project of theirs (as a new
-- character, or onto one they already wrote). Same single-use claim, same 48-hour revoke as a code.
ALTER TABLE mv_character_shares ADD COLUMN IF NOT EXISTS addressed_to uuid REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS mv_character_shares_addressed_idx ON mv_character_shares (addressed_to, created_at DESC) WHERE addressed_to IS NOT NULL;
