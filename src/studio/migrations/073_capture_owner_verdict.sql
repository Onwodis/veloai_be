-- The creator's own say on a capture (musicvideo/capture.ts decideCapture), over the director's:
--
--   owner_verdict  APPROVED (in use; approving one the director had not approved yet makes the
--                  director's review approve it) · UNAPPROVED (taken off the character) · null (the
--                  director's verdict stands)
--   owner_at       when they decided
--   owner_note     why (optional)
--   applied        what an unapproved capture had given the character (capture, singing stills,
--                  performance note, or vibe), kept so approving it again puts it straight back
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS owner_verdict varchar(12) CHECK (owner_verdict IN ('APPROVED', 'UNAPPROVED'));
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS owner_at timestamptz;
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS owner_note varchar(600);
ALTER TABLE mv_captures ADD COLUMN IF NOT EXISTS applied jsonb;
