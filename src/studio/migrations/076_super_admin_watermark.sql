-- Super admin videos are never watermarked unless the super admin asks for it (2026-12-10).
--
-- A project whose workspace is owned by a SUPER_ADMIN renders clean by default (media/watermark.ts
-- projectWatermarked). The super admin can still put the platform watermark on one of those projects
-- on purpose ("Add watermark"): watermark_added_at records that explicit choice (and who made it);
-- clearing it takes the watermark off again. Other projects are unchanged (watermarked until paid off).
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS watermark_added_at timestamptz;
ALTER TABLE studio_projects ADD COLUMN IF NOT EXISTS watermark_added_by_id uuid;
