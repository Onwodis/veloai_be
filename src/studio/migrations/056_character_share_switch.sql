-- A character ID can also be pasted ONTO an existing character (already written into scenes):
-- it keeps its id, name, role and place in every scene and takes the shared look. What it had
-- before is kept here, so revoking (within 48 h) restores it instead of removing the character.
ALTER TABLE mv_character_shares ADD COLUMN IF NOT EXISTS previous_state jsonb;
