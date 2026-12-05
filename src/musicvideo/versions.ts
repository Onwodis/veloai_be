/**
 * Versions of a music video: the original and the copies made from it in another look (anime, 3D,
 * comic, clay). Each version is its own project (its own storyboard, shots and master) that points
 * back at the original (studio_projects.version_of, migration 067), so:
 *
 *   - every version is listed together, the original first, from any of them;
 *   - the original is never touched by a version, and is always one click away;
 *   - a new version starts clean for its look: the copy keeps the song, lyrics, cast, story, lyrics
 *     video and settings, but none of the original's filmed shots, master or clips (those were filmed
 *     in the other look and would end up mixed into it).
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { readUrl } from '../services/storage.service.js';
import { sql } from '../studio/sql.js';
import { VISUAL_STYLES, type VisualStyle } from '../studio/cinema.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { deleteAllVideos } from './sceneTools.js';
import { access, load, view } from './service.js';

export interface VersionItem {
  id: string;
  title: string;
  /** "Anime version", …; null for the original. */
  label: string | null;
  original: boolean;
  visualStyle: VisualStyle;
  stage: string;
  hasMaster: boolean;
  thumbUrl: string | null;
  updatedAt: string;
}

interface VersionRow {
  id: string;
  title: string;
  versionOf: string | null;
  versionLabel: string | null;
  outputKey: string | null;
  thumbKey: string | null;
  updatedAt: Date;
  visualStyle: VisualStyle | null;
  stage: string | null;
}

/** The original of a project (itself when it is the original). */
async function originalOf(workspaceId: string, projectId: string): Promise<string> {
  const [row] = await sql<{ versionOf: string | null }[]>`SELECT version_of FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId}`;
  if (!row) throw AppError.notFound('Project');
  return row.versionOf ?? projectId;
}

/** The original and all its versions (in the bin: left out), the original first, then oldest first. */
export async function listVersions(auth: AuthContext, workspaceId: string, projectId: string): Promise<{ originalId: string; current: string; versions: VersionItem[] }> {
  await access(auth, workspaceId, false);
  const originalId = await originalOf(workspaceId, projectId);
  const rows = await sql<VersionRow[]>`
    SELECT p.id, p.title, p.version_of, p.version_label, p.output_key, p.thumb_key, p.updated_at, m.visual_style, m.stage
    FROM studio_projects p LEFT JOIN mv_projects m ON m.project_id = p.id
    WHERE p.workspace_id = ${workspaceId} AND p.kind = 'MUSIC_VIDEO' AND p.deleted_at IS NULL
      AND (p.id = ${originalId} OR p.version_of = ${originalId})
    ORDER BY (p.id = ${originalId}) DESC, p.created_at`;
  const versions = await Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      title: row.title,
      label: row.id === originalId ? null : (row.versionLabel ?? 'Version'),
      original: row.id === originalId,
      visualStyle: row.visualStyle ?? 'human',
      stage: row.stage ?? 'SONG',
      hasMaster: Boolean(row.outputKey),
      thumbUrl: row.thumbKey ? await readUrl(row.thumbKey).catch(() => null) : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
  );
  return { originalId, current: projectId, versions };
}

/**
 * Turns a fresh copy (the project hand-over engine's duplicate) into a version of `of` in `style`:
 * linked to the original, titled for its look, switched to that look, and cleared of the shots,
 * master, clips and cold open filmed in the old look. Its storyboard stays, marked as written for
 * the old look, so Auto Director rewrites it for the new one (and never on a plain re-run).
 */
export async function makeVersion(auth: AuthContext, workspaceId: string, copyId: string, input: { of: string; style: VisualStyle }) {
  await access(auth, workspaceId, true);
  if (input.of === copyId) throw AppError.badRequest('A project can’t be a version of itself.');
  const { mv } = await load(workspaceId, copyId);
  const [source] = await sql<{ id: string; title: string; versionOf: string | null }[]>`
    SELECT id, title, version_of FROM studio_projects WHERE id = ${input.of} AND workspace_id = ${workspaceId} AND kind = 'MUSIC_VIDEO' AND deleted_at IS NULL`;
  if (!source) throw AppError.notFound('Original project');
  const originalId = source.versionOf ?? source.id;
  const [original] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${originalId}`;
  const label = labelOf(input.style);
  const title = `${original?.title ?? source.title} · ${label}`.slice(0, 120);

  // Nothing filmed in the other look stays in this one.
  await deleteAllVideos(auth, workspaceId, copyId, { master: true, clips: true, coldOpen: true }).catch((error: unknown) => {
    // A copy can't be assembling or sequencing (the engine copies neither state); log and go on.
    logger.warn({ err: error, copyId }, 'version: old shots not cleared');
  });
  await sql`UPDATE studio_projects SET version_of = ${originalId}, version_label = ${label}, title = ${title}, updated_at = now() WHERE id = ${copyId}`;
  // The storyboard was written for the look it came from (live action, usually).
  await sql`
    UPDATE mv_projects SET visual_style = ${input.style}, storyboard_style = COALESCE(storyboard_style, ${mv.visualStyle ?? 'human'}), updated_at = now()
    WHERE project_id = ${copyId}`;
  logger.info({ copyId, originalId, style: input.style }, 'music video version made');
  return view(auth, workspaceId, copyId);
}

/** "Anime version", "3D animated film version", … */
function labelOf(id: VisualStyle): string {
  const name = VISUAL_STYLES[id].label;
  return id === 'human' ? 'Live-action version' : `${name} version`;
}
