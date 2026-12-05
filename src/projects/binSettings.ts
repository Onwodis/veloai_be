/**
 * How long a deleted project waits in the bin before it is erased for good (rows and every file).
 * Two months unless the super admin changes it (platform_settings 'project_bin'). Until then a super
 * admin can restore it; the owner's own list no longer shows it.
 */
import { z } from 'zod';
import { json, sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';

export const DEFAULT_BIN_DAYS = 60;
export const binSettingsSchema = z.strictObject({ days: z.number().int().min(1).max(365) });
export type BinSettings = z.infer<typeof binSettingsSchema>;

let cache: { days: number; at: number } | null = null;

export async function getBinDays(): Promise<number> {
  if (cache && Date.now() - cache.at < 60_000) return cache.days;
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM platform_settings WHERE key = 'project_bin'`.catch(() => []);
  const parsed = binSettingsSchema.safeParse(row?.value);
  const days = parsed.success ? parsed.data.days : DEFAULT_BIN_DAYS;
  cache = { days, at: Date.now() };
  return days;
}

export async function saveBinDays(days: number, actorId: string): Promise<number> {
  const value = binSettingsSchema.parse({ days });
  await sql`
    INSERT INTO platform_settings (key, value, updated_by_id, updated_at) VALUES ('project_bin', ${json(value)}, ${actorId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`;
  cache = { days: value.days, at: Date.now() };
  logger.info({ actorId, days: value.days }, 'project bin period changed');
  return value.days;
}
