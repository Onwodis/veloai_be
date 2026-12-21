-- Face photo links (be/src/musicvideo/identityCapture.ts, 2026-12-21): a cast member opens an emailed
-- link and is directed, one shot at a time, through the angles of their face (straight on, each side,
-- chin up and down), a set of real emotions and two body framings (head and shoulders, waist up).
-- The page takes each photo itself when the live face reading matches what was asked and the picture
-- is sharp; every photo is checked by the director (sharp, lit, unfiltered, nothing over the face, the
-- same person as the straight-on photo). Approved, the photos become the character's first identity
-- references: real photos of the real person, never an edited or generated picture.
CREATE TABLE IF NOT EXISTS mv_identity_captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  character_id uuid NOT NULL REFERENCES mv_characters(id) ON DELETE CASCADE,
  created_by uuid NOT NULL,
  person_name varchar(120) NOT NULL,
  person_email varchar(200) NOT NULL,
  message text NOT NULL DEFAULT '',
  -- OPEN (link out) · APPROVED (every shot passed; the character uses the photos) · EXPIRED · CANCELED
  status varchar(12) NOT NULL DEFAULT 'OPEN',
  token varchar(64) UNIQUE,
  previous_tokens text[] NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  rounds integer NOT NULL DEFAULT 1,
  upload_grants integer NOT NULL DEFAULT 0,
  -- Per shot id: the photo, what the page measured and the director's check.
  shots jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- What the character had before these photos were put on it (to put back on "unapprove").
  applied jsonb,
  consent_at timestamptz,
  consent_name varchar(120),
  consent_ip varchar(64),
  owner_verdict varchar(12),
  owner_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mv_identity_captures_project_idx ON mv_identity_captures (project_id, character_id, created_at DESC);
-- The approved face photos in use: { captureId, at, stills: [{ shot, label, key }] }.
ALTER TABLE mv_characters ADD COLUMN IF NOT EXISTS identity jsonb;
