/**
 * Venues & props: the reading side (no service imports, so the studio's generation can use it without an
 * import cycle). sets.ts is the editing side.
 */
import { sql } from '../studio/sql.js';

export type SetKind = 'VENUE' | 'PROP';

export interface SetRow {
  id: string;
  projectId: string;
  workspaceId: string;
  kind: SetKind;
  position: number;
  name: string;
  description: string;
  photoAssetId: string | null;
  generated: boolean;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function setRows(projectId: string): Promise<SetRow[]> {
  return sql<SetRow[]>`SELECT * FROM mv_sets WHERE project_id = ${projectId} ORDER BY kind, position, created_at`;
}

/* ------------------------------------------------------------------ scripts: @Name */

/** The venues / props a text names with @Name (case-insensitive, whole names, longest first). */
export function mentioned<T extends { name: string }>(text: string, items: readonly T[]): T[] {
  const lower = text.toLowerCase();
  return [...items]
    .sort((a, b) => b.name.length - a.name.length)
    .filter((item) => {
      const at = lower.indexOf(`@${item.name.toLowerCase()}`);
      if (at < 0) return false;
      const after = lower[at + item.name.length + 1];
      return after === undefined || !/[\p{L}\p{N}]/u.test(after);
    });
}

/** The text with the @ marks taken off ("@Ada walks onto @Rooftop" → "Ada walks onto Rooftop"): what the models read. */
export const withoutAt = (text: string): string => text.replace(/(^|[\s(])@(?=[\p{L}\p{N}])/gu, '$1');

/** What generation needs for one scene: its venue (picked, else the first @venue in its words) and the props it names. */
export function setsForScene(scene: { venueId?: string | null; description: string; prompt: string | null }, rows: readonly SetRow[]) {
  const text = `${scene.description} ${scene.prompt ?? ''}`;
  const venues = rows.filter((row) => row.kind === 'VENUE');
  const venue = (scene.venueId ? venues.find((row) => row.id === scene.venueId) : undefined) ?? mentioned(text, venues)[0];
  const props = mentioned(text, rows.filter((row) => row.kind === 'PROP'));
  return { venue, props };
}
