/**
 * Venues & props: the reading side (no service imports, so the studio's generation can use it without an
 * import cycle). sets.ts is the editing side.
 */
import { sql } from '../studio/sql.js';
import { accessoriesIn } from '../accessories/use.js';
import type { Accessory } from '../accessories/types.js';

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

/** Props described in one shot at most: more than this and the engine gets none of them right. */
const MAX_PROPS = 4;

/**
 * What generation needs for one scene: its venue (picked, else the first @venue in its words) and the props it
 * names: the video's own, then anything from the accessories store (the creator's and the app's).
 */
export function setsForScene(scene: { venueId?: string | null; description: string; prompt: string | null }, rows: readonly SetRow[], store: readonly Accessory[] = []) {
  const text = `${scene.description} ${scene.prompt ?? ''}`;
  const venues = rows.filter((row) => row.kind === 'VENUE');
  const venue = (scene.venueId ? venues.find((row) => row.id === scene.venueId) : undefined) ?? mentioned(text, venues)[0];
  const own: PickedProp[] = mentioned(text, rows.filter((row) => row.kind === 'PROP'));
  // Their own prop with that name (or a longer one holding it) wins over the store's.
  const names = own.map((prop) => prop.name.toLowerCase());
  const called: PickedProp[] = accessoriesIn(text, store)
    .filter(({ item }) => !names.some((name) => name.includes(item.name.toLowerCase())) && item.name.toLowerCase() !== venue?.name.toLowerCase())
    .map(({ item, description }) => ({ name: item.name, description, photoAssetId: null }));
  return { venue, props: [...own, ...called].slice(0, MAX_PROPS) };
}
export type PickedProp = Pick<SetRow, 'name' | 'description' | 'photoAssetId'>;

const placeWords = (text: string): Set<string> => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((word) => !['with', 'night', 'evening', 'morning', 'afternoon', 'dusk', 'dawn', 'inside', 'outside'].includes(word)));
/**
 * Pure: the venue a scene belongs to after its written place changed: the one the new words name, the one it had
 * while the words still describe it, else none (a rewritten scene must not be filmed in its old place).
 */
export function venueForPlace(location: string, currentId: string | null, rows: readonly Pick<SetRow, 'id' | 'kind' | 'name' | 'description'>[]): string | null {
  const venues = rows.filter((row) => row.kind === 'VENUE');
  const lower = location.toLowerCase();
  const named = [...venues].sort((a, b) => b.name.length - a.name.length).find((venue) => lower.includes(venue.name.toLowerCase()));
  if (named) return named.id;
  const current = venues.find((venue) => venue.id === currentId);
  if (!current) return null;
  const said = [...placeWords(location)];
  const known = placeWords(`${current.name} ${current.description}`);
  return !said.length || said.filter((word) => known.has(word)).length / said.length >= 0.5 ? current.id : null;
}
