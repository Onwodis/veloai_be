/**
 * A project's exported files, in one place: the film (the master), the lyric video and the quick
 * clips. Each can be watched, downloaded (named from its tags) and re-tagged: the tags written into
 * the MP4 (title, artist, album, genre, release date, copyright, ISRC, note) and its download name.
 *
 * Re-tagging rewrites only the container (ffmpeg -c copy: no re-encode, a few seconds) into a NEW
 * storage key, so devices and caches never keep a stale copy under the old name; the old file goes.
 *
 * The Exported files page lists them a page at a time; any of them can be renamed (its download name:
 * no rewrite) or deleted, one or a selection at once (the file, its thumbnail and smaller copies go;
 * deleting the master sends the project back to draft so it can be mastered again).
 *
 * "New export": a file this person has neither seen (in Exported files, or the announcement) nor
 * downloaded is announced the next time they open the project (project_export_seen, per file key:
 * every export has its own key).
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ffmpeg } from '../media/ffmpeg.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { workspaceAccess } from '../commercials/companies.js';
import type { ExportDetails } from '../musicvideo/lyricVideo.js';
import { deleteObject, downloadToFile, readUrl, uploadFile } from '../services/storage.service.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { exportTitle } from '../utils/exportTitle.js';
import { logger } from '../utils/logger.js';
import { forgetSmallerCopies, smallerCopy, smallerEstimates, type smallerSchema, type SmallerSource } from './smallerCopy.js';

/** Exports made before this feature existed are never announced as new. */
const ANNOUNCE_SINCE = Date.parse('2026-12-05T00:00:00Z');
/** Nor are old ones: an export is "new" for a month. */
const ANNOUNCE_DAYS = 30;

const text = (max: number) => z.string().trim().max(max).optional();
export const detailsSchema = z.strictObject({
  title: text(200),
  artist: text(200),
  album: text(200),
  genre: text(80),
  releaseAt: text(40),
  copyright: text(200),
  isrc: text(20),
  description: text(1000),
  fileName: text(120),
});
export const seenSchema = z.strictObject({ keys: z.array(z.string().min(1).max(600)).min(1).max(50) });
export const pageQuery = z.object({ page: z.coerce.number().int().min(1).max(1000).optional(), pageSize: z.coerce.number().int().min(1).max(50).optional() });
export const renameSchema = z.strictObject({ name: z.string().trim().min(1).max(120) });
const REF = /^(film|lyric-video|clip:[0-9a-f-]{36})$/;
export const deleteSchema = z.strictObject({ refs: z.array(z.string().regex(REF)).min(1).max(100) });

export type ExportKind = 'FILM' | 'LYRIC_VIDEO' | 'CLIP';

interface ExportRecord {
  /** 'film' | 'lyric-video' | 'clip:<id>' */
  ref: string;
  kind: ExportKind;
  label: string;
  key: string;
  thumbKey: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  exportedAt: Date | null;
  details: ExportDetails;
  /** The name it downloads under when no file name is set. */
  defaultName: string;
}

interface ProjectRow {
  id: string;
  title: string;
  kind: string;
  outputKey: string | null;
  thumbKey: string | null;
  outputDuration: number | null;
  outputSize: string | number | null;
  finishedAt: Date | null;
  outputDetails: ExportDetails | null;
}

async function project(auth: AuthContext, workspaceId: string, projectId: string, write: boolean): Promise<ProjectRow> {
  await workspaceAccess(auth, workspaceId, write);
  const [row] = await sql<ProjectRow[]>`
    SELECT id, title, kind, output_key, thumb_key, output_duration, output_size, finished_at, output_details
    FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!row) throw AppError.notFound('Project');
  return row;
}

const safeName = (name: string): string => `${name.replace(/[^\w .()&,'-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video'}.mp4`;

/** Every exported file of the project, newest first. */
async function records(row: ProjectRow): Promise<ExportRecord[]> {
  const title = exportTitle(row.title);
  const out: ExportRecord[] = [];
  if (row.outputKey) {
    out.push({
      ref: 'film',
      kind: 'FILM',
      label: row.kind === 'MUSIC_VIDEO' ? 'The music video (master)' : 'The film',
      key: row.outputKey,
      thumbKey: row.thumbKey,
      durationSec: row.outputDuration !== null ? Number(row.outputDuration) : null,
      sizeBytes: row.outputSize !== null ? Number(row.outputSize) : null,
      width: null,
      height: null,
      exportedAt: row.finishedAt,
      details: row.outputDetails ?? {},
      defaultName: title,
    });
  }
  if (row.kind === 'MUSIC_VIDEO') {
    const [mv] = await sql<{ lyricVideo: { output?: { key: string; thumbKey: string; durationSec: number; sizeBytes: number; width: number; height: number; renderedAt: string; details?: ExportDetails } | null } | null }[]>`
      SELECT lyric_video FROM mv_projects WHERE project_id = ${row.id}`;
    const lyric = mv?.lyricVideo?.output;
    if (lyric?.key) {
      out.push({
        ref: 'lyric-video',
        kind: 'LYRIC_VIDEO',
        label: 'Lyric video',
        key: lyric.key,
        thumbKey: lyric.thumbKey,
        durationSec: lyric.durationSec,
        sizeBytes: lyric.sizeBytes,
        width: lyric.width || null,
        height: lyric.height || null,
        exportedAt: lyric.renderedAt ? new Date(lyric.renderedAt) : null,
        details: lyric.details ?? {},
        defaultName: `${title} (lyric video)`,
      });
    }
    const clips = await sql<{ id: string; name: string; outputKey: string; thumbKey: string | null; durationSec: string | null; sizeBytes: string | null; finishedAt: Date | null; details: ExportDetails | null }[]>`
      SELECT id, name, output_key, thumb_key, duration_sec, size_bytes, finished_at, details FROM mv_clips
      WHERE project_id = ${row.id} AND status = 'READY' AND output_key IS NOT NULL ORDER BY finished_at DESC NULLS LAST LIMIT 1000`;
    for (const clip of clips) {
      out.push({
        ref: `clip:${clip.id}`,
        kind: 'CLIP',
        label: `Clip · ${clip.name}`,
        key: clip.outputKey,
        thumbKey: clip.thumbKey,
        durationSec: clip.durationSec !== null ? Number(clip.durationSec) : null,
        sizeBytes: clip.sizeBytes !== null ? Number(clip.sizeBytes) : null,
        width: null,
        height: null,
        exportedAt: clip.finishedAt,
        details: clip.details ?? {},
        defaultName: exportTitle(clip.name),
      });
    }
  }
  return out.sort((a, b) => (b.exportedAt?.getTime() ?? 0) - (a.exportedAt?.getTime() ?? 0));
}

const isNew = (record: ExportRecord, seen: Set<string>): boolean => {
  const at = record.exportedAt?.getTime() ?? 0;
  return !seen.has(record.key) && at > ANNOUNCE_SINCE && at > Date.now() - ANNOUNCE_DAYS * 86_400_000;
};

async function seenBy(projectId: string, userId: string): Promise<{ seen: Set<string>; downloaded: Set<string> }> {
  const rows = await sql<{ fileKey: string; downloaded: boolean }[]>`SELECT file_key, downloaded FROM project_export_seen WHERE project_id = ${projectId} AND user_id = ${userId}`;
  return { seen: new Set(rows.map((row) => row.fileKey)), downloaded: new Set(rows.filter((row) => row.downloaded).map((row) => row.fileKey)) };
}

async function present(record: ExportRecord, seen: { seen: Set<string>; downloaded: Set<string> }) {
  return {
    ref: record.ref,
    kind: record.kind,
    label: record.label,
    key: record.key,
    url: await readUrl(record.key),
    thumbUrl: record.thumbKey ? await readUrl(record.thumbKey) : null,
    durationSec: record.durationSec,
    sizeBytes: record.sizeBytes,
    width: record.width,
    height: record.height,
    exportedAt: record.exportedAt?.toISOString() ?? null,
    details: record.details,
    fileName: safeName(record.details.fileName || record.defaultName),
    isNew: isNew(record, seen.seen),
    downloaded: seen.downloaded.has(record.key),
    /** Estimated bytes of a smaller copy, per resolution and squeeze (null: length unknown). */
    smaller: smallerEstimates(sourceOf(record)),
  };
}

const sourceOf = (record: ExportRecord): SmallerSource => ({
  key: record.key,
  durationSec: record.durationSec,
  sizeBytes: record.sizeBytes,
  baseName: safeName(record.details.fileName || record.defaultName).replace(/\.mp4$/i, ''),
});

/** A lighter copy of an exported file for sharing (smallerCopy.ts): started, in progress, or ready. */
export async function exportSmaller(auth: AuthContext, workspaceId: string, projectId: string, ref: string, input: z.infer<typeof smallerSchema>) {
  const row = await project(auth, workspaceId, projectId, false);
  const record = await find(row, ref);
  const result = await smallerCopy(workspaceId, projectId, sourceOf(record), input.quality, input.compression);
  if (result.state === 'ready') await mark(projectId, auth.userId, [record.key], true);
  return result;
}
export type ExportView = Awaited<ReturnType<typeof present>>;

/** The exported files, newest first: all of them, or one page (`page` from 1, `pageSize` up to 50). */
export async function listExports(auth: AuthContext, workspaceId: string, projectId: string, paging: { page?: number | undefined; pageSize?: number | undefined } = {}) {
  const row = await project(auth, workspaceId, projectId, false);
  const seen = await seenBy(projectId, auth.userId);
  const all = await records(row);
  const pageSize = paging.pageSize ?? Math.max(1, all.length);
  const pages = Math.max(1, Math.ceil(all.length / pageSize));
  const page = Math.min(paging.page ?? 1, pages);
  const slice = paging.pageSize ? all.slice((page - 1) * pageSize, page * pageSize) : all;
  const files = await Promise.all(slice.map((record) => present(record, seen)));
  const bytes = all.reduce((sum, record) => sum + (record.sizeBytes ?? 0), 0);
  return { projectTitle: row.title, files, unseen: all.filter((record) => isNew(record, seen.seen)).length, total: all.length, page, pageSize, pages, bytes };
}

/** A new download name for an exported file (only the name: the file is not rewritten). Clips are renamed too. */
export async function renameExport(auth: AuthContext, workspaceId: string, projectId: string, ref: string, name: string) {
  const row = await project(auth, workspaceId, projectId, true);
  const record = await find(row, ref);
  const fileName = name.replace(/\.mp4$/i, '').trim().slice(0, 120);
  if (!fileName) throw AppError.badRequest('Give the file a name.');
  const details = { ...record.details, fileName };
  if (record.kind === 'FILM') await sql`UPDATE studio_projects SET output_details = ${json(details)}, updated_at = now() WHERE id = ${projectId}`;
  else if (record.kind === 'LYRIC_VIDEO') await sql`UPDATE mv_projects SET lyric_video = jsonb_set(lyric_video, '{output,details}', ${json(details)}::jsonb), updated_at = now() WHERE project_id = ${projectId}`;
  else await sql`UPDATE mv_clips SET name = ${fileName.slice(0, 80)}, details = ${json(details)} WHERE id = ${ref.slice('clip:'.length)} AND project_id = ${projectId}`;
  logger.info({ projectId, ref, by: auth.userId }, 'export renamed');
  return { ref, fileName: safeName(fileName) };
}

/**
 * Deletes exported files (one, or a selection): the file, its thumbnail and any smaller copies. A clip
 * goes for good; the lyric video's settings stay (render it again any time); the master is cleared and
 * the project goes back to draft, so it can be mastered again.
 */
export async function deleteExports(auth: AuthContext, workspaceId: string, projectId: string, refs: string[]) {
  const row = await project(auth, workspaceId, projectId, true);
  const all = await records(row);
  const chosen = all.filter((record) => refs.includes(record.ref));
  if (!chosen.length) throw AppError.notFound('Exported file');
  for (const record of chosen) {
    if (record.kind === 'LYRIC_VIDEO') {
      const { deleteLyricVideo } = await import('../musicvideo/lyricVideo.js');
      await deleteLyricVideo(auth, workspaceId, projectId);
    } else {
      if (record.kind === 'FILM') {
        await sql`
          UPDATE studio_projects SET output_key = NULL, output_size = NULL, output_duration = NULL, output_details = NULL,
            status = CASE WHEN status = 'READY' THEN 'DRAFT' ELSE status END, updated_at = now()
          WHERE id = ${projectId}`;
      } else {
        const [clip] = await sql<{ thumbKey: string | null }[]>`DELETE FROM mv_clips WHERE id = ${record.ref.slice('clip:'.length)} AND project_id = ${projectId} RETURNING thumb_key`;
        if (clip?.thumbKey) await deleteObject(clip.thumbKey).catch(() => undefined);
      }
      await deleteObject(record.key).catch(() => undefined);
    }
    await forgetSmallerCopies(workspaceId, projectId, record.key).catch(() => undefined);
    await sql`DELETE FROM project_export_seen WHERE project_id = ${projectId} AND file_key = ${record.key}`;
  }
  logger.info({ projectId, refs: chosen.map((record) => record.ref), by: auth.userId }, 'exports deleted');
  return { deleted: chosen.map((record) => record.ref) };
}

/** Per project, how many exports this person has not seen (the list's "New export" badge). */
export async function unseenCounts(auth: AuthContext, workspaceId: string, projectIds: string[]): Promise<Record<string, number>> {
  await workspaceAccess(auth, workspaceId, false);
  const out: Record<string, number> = {};
  const rows = await sql<ProjectRow[]>`
    SELECT id, title, kind, output_key, thumb_key, output_duration, output_size, finished_at, output_details
    FROM studio_projects WHERE workspace_id = ${workspaceId} AND id = ANY(${projectIds}::uuid[]) AND deleted_at IS NULL`;
  for (const row of rows) {
    const seen = await seenBy(row.id, auth.userId);
    const count = (await records(row)).filter((record) => isNew(record, seen.seen)).length;
    if (count) out[row.id] = count;
  }
  return out;
}

async function mark(projectId: string, userId: string, keys: string[], downloaded: boolean): Promise<void> {
  for (const key of keys) {
    await sql`
      INSERT INTO project_export_seen (project_id, user_id, file_key, downloaded) VALUES (${projectId}, ${userId}, ${key}, ${downloaded})
      ON CONFLICT (project_id, user_id, file_key) DO UPDATE SET downloaded = project_export_seen.downloaded OR EXCLUDED.downloaded, seen_at = now()`;
  }
}

/** Seen (opened in Exported files, or the announcement dismissed). */
export async function markExportsSeen(auth: AuthContext, workspaceId: string, projectId: string, keys: string[]) {
  const row = await project(auth, workspaceId, projectId, false);
  const known = new Set((await records(row)).map((record) => record.key));
  await mark(projectId, auth.userId, keys.filter((key) => known.has(key)), false);
  return listExports(auth, workspaceId, projectId);
}

async function find(row: ProjectRow, ref: string): Promise<ExportRecord> {
  const record = (await records(row)).find((item) => item.ref === ref);
  if (!record) throw AppError.notFound('Exported file');
  return record;
}

/** A download link named from the file's tags (and the file counts as seen and downloaded). */
export async function exportDownload(auth: AuthContext, workspaceId: string, projectId: string, ref: string) {
  const row = await project(auth, workspaceId, projectId, false);
  const record = await find(row, ref);
  const fileName = safeName(record.details.fileName || record.defaultName);
  await mark(projectId, auth.userId, [record.key], true);
  return { url: await readUrl(record.key, fileName), fileName };
}

/** Every MP4 tag set explicitly (an empty value clears it), so edits can also remove a tag. */
function tagArgs(details: ExportDetails): string[] {
  const clean = (value: string | undefined): string => (value ?? '').replace(/[\r\n]+/g, ' ').trim();
  const comment = [clean(details.description), details.isrc ? `ISRC ${clean(details.isrc)}` : ''].filter(Boolean).join(' · ');
  const pairs: [string, string][] = [
    ['title', clean(details.title)],
    ['artist', clean(details.artist)],
    ['album_artist', clean(details.artist)],
    ['album', clean(details.album)],
    ['genre', clean(details.genre)],
    ['date', clean(details.releaseAt)],
    ['copyright', clean(details.copyright)],
    ['description', clean(details.description)],
    ['comment', comment],
  ];
  return pairs.flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
}

/** A fresh key beside the old one (…-t<time>.mp4), replacing any earlier re-tag suffix. */
const retaggedKey = (key: string): string => key.replace(/(?:-t[0-9a-z]+)?\.mp4$/i, '') + `-t${Date.now().toString(36)}.mp4`;

/** Writes new tags into the file (no re-encode) and keeps them with the export. */
export async function updateExportDetails(auth: AuthContext, workspaceId: string, projectId: string, ref: string, input: z.infer<typeof detailsSchema>) {
  const row = await project(auth, workspaceId, projectId, true);
  const record = await find(row, ref);
  const details: ExportDetails = Object.fromEntries(Object.entries(input).filter(([, value]) => typeof value === 'string' && value.trim())) as ExportDetails;
  const dir = await mkdtemp(join(tmpdir(), 'retag-'));
  const key = retaggedKey(record.key);
  let committed = false;
  try {
    const source = join(dir, 'in.mp4');
    const out = join(dir, 'out.mp4');
    await downloadToFile(record.key, source);
    await ffmpeg(['-i', source, '-map', '0', '-c', 'copy', '-map_metadata', '0', ...tagArgs(details), '-movflags', '+faststart', out]);
    await uploadFile(key, out, 'video/mp4');
    const size = (await stat(out)).size;
    if (record.kind === 'FILM') {
      await sql`UPDATE studio_projects SET output_key = ${key}, output_size = ${size}, output_details = ${json(details)}, updated_at = now() WHERE id = ${projectId}`;
    } else if (record.kind === 'LYRIC_VIDEO') {
      await sql`
        UPDATE mv_projects SET lyric_video = jsonb_set(jsonb_set(jsonb_set(lyric_video, '{output,key}', to_jsonb(${key}::text)), '{output,details}', ${json(details)}::jsonb), '{output,sizeBytes}', to_jsonb(${size}::bigint)),
          updated_at = now()
        WHERE project_id = ${projectId}`;
    } else {
      await sql`UPDATE mv_clips SET output_key = ${key}, size_bytes = ${size}, details = ${json(details)} WHERE id = ${ref.slice('clip:'.length)} AND project_id = ${projectId}`;
    }
    committed = true;
    // Re-tagging is not a new export: whoever had seen it still has.
    await sql`
      INSERT INTO project_export_seen (project_id, user_id, file_key, downloaded)
      SELECT project_id, user_id, ${key}, downloaded FROM project_export_seen WHERE project_id = ${projectId} AND file_key = ${record.key}
      ON CONFLICT DO NOTHING`;
    await deleteObject(record.key).catch(() => undefined);
    // Smaller copies of the old file carry the old tags and name: made again on request.
    await forgetSmallerCopies(workspaceId, projectId, record.key).catch(() => undefined);
    logger.info({ projectId, ref, by: auth.userId }, 'export re-tagged');
  } catch (error) {
    if (committed) {
      // The file is re-tagged and in use; only the bookkeeping after it hiccupped.
      logger.warn({ err: error, projectId, ref }, 'export re-tagged; seen marks not carried over');
      return listExports(auth, workspaceId, projectId);
    }
    await deleteObject(key).catch(() => undefined);
    if (error instanceof AppError) throw error;
    logger.warn({ err: error, projectId, ref }, 'export re-tag failed');
    throw AppError.badRequest('The file could not be re-tagged. Try again; the file is unchanged.');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return listExports(auth, workspaceId, projectId);
}
