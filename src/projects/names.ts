/** Project names the app writes itself (a duplicate is named for its kind, numbered when needed). */
import { sql } from '../studio/sql.js';

const KIND_LABEL: Record<string, string> = { MUSIC_VIDEO: 'Music video', AI_VIDEO: 'AI video', AD: 'Ad' };

/** "Music video", "AI video": what kind of project it is, in words. */
export const kindLabel = (kind: string): string => KIND_LABEL[kind] ?? kind.charAt(0) + kind.slice(1).toLowerCase().replace(/_/g, ' ');

/** "Music video copy", then "Music video copy 2", 3… (unique among the workspace's projects). */
export async function copyTitle(kind: string, workspaceId: string): Promise<string> {
  const base = `${kindLabel(kind)} copy`;
  const rows = await sql<{ title: string }[]>`
    SELECT title FROM studio_projects WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND lower(title) LIKE ${`${base.toLowerCase()}%`}`;
  const taken = new Set(rows.map((row) => row.title.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let number = 2; number < 1000; number += 1) if (!taken.has(`${base} ${number}`.toLowerCase())) return `${base} ${number}`;
  return `${base} ${Date.now()}`;
}
