-- 1. Per-project video models (studio/videoModels.ts): { imageToVideo?, textToVideo?, referenceVideo? }
--    as catalog model ids; empty = the platform defaults. Ignored while the super admin has user
--    choice switched off; "Reset every project" empties them all.
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS model_picks jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 2. Showcase links (sharing): a public page that plays the storyboard's generated scenes in order
--    over the song, as a work in progress (needs the first 4+ scenes filmed).
ALTER TABLE share_links DROP CONSTRAINT IF EXISTS share_links_asset_kind_check;
ALTER TABLE share_links ADD CONSTRAINT share_links_asset_kind_check CHECK (asset_kind IN ('PROJECT_OUTPUT', 'TAKE', 'AD_VERSION', 'ASSET', 'SHOWCASE'));
