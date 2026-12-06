/**
 * Project clone engine: a complete, independent copy of a studio project (database rows + stored
 * files) in another workspace or the same one, owned by another user or the same one. Used by
 * "Send a copy", "Transfer ownership" (copy, then the original is purged) and "Duplicate".
 *
 * How it stays complete without listing every column:
 *   rows    each table's rows go out as JSON (row_to_json) and come back in (json_populate_recordset);
 *           every id of a copied row, and the project's and workspace's ids, is swapped for its new
 *           id wherever it appears: columns, arrays, JSON and file keys (whose folders carry ids)
 *   files   every object under the project's folder is copied server side (no download) to the new
 *           folder, same layout with ids swapped; files the rows point to outside the folder (a
 *           personal upload, a likeness photo) are copied into the new project's handover/ folder
 *   guard   the database's foreign keys are read first: a table that points at a project and is not
 *           listed below (copied, or deliberately left out) stops the copy, so a new feature can
 *           never be dropped from copies silently
 *   order   the new project row is written first, hidden, so every copied file is counted to the new
 *           owner from the start; the other rows go in one transaction at the end and un-hide it.
 *           Any failure purges the half-made copy (rows + files): nothing is left behind.
 * Running work never comes along: billing holds are cleared, running jobs are left out (the copy
 * only starts when nothing is running), and the sender's history, links and inbox stay with them.
 */
import { createHash, randomUUID } from 'node:crypto';
import { CopyObjectCommand } from '@aws-sdk/client-s3';
import { track, type ObjectKind } from '../storage/ledger.js';
import { headObject, listObjects, s3 } from '../services/storage.service.js';
import { env } from '../config/env.js';
import { purgeProject } from '../studio/service.js';
import { sql, type Tx } from '../studio/sql.js';
import { ACTIVE_TAKE } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

/** Copied, parents before children (foreign keys are checked row by row). */
const COPIED = [
  'studio_projects',
  'mv_projects',
  'studio_assets',
  'mv_characters',
  'studio_scenes',
  'studio_takes',
  'mv_character_photos',
  'mv_messages',
  'mv_clips',
  'mv_prologues',
  'mv_remixes',
  'ad_projects',
  'ad_messages',
  // The project's own lessons (studio/lessons.ts: corrections its next prompts carry); global ones have no project and stay shared.
  'studio_lessons',
] as const;
type CopiedTable = (typeof COPIED)[number];

/** Deliberately not copied: the sender's history, public links, upload links, payments, share records, hand-overs. */
const LEFT_OUT = new Set([
  'project_pushes',
  'project_undo',
  'share_links',
  'mv_intake_links',
  // Performance capture sessions: the singer's raw recordings and links (the approved guide lives on the character).
  'mv_captures',
  'watermark_removals',
  'mv_character_shares',
  'project_offers',
  // The sender's paid cloud restore points (backup/service.ts): the copy makes its own.
  'project_backups',
  // Working notes (projects/overview.ts): the sender's own, never handed to someone else.
  'project_notes',
  // Who has seen which exported file (projects/exports.ts): the sender's, per person.
  'project_export_seen',
]);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Storage keys inside row text (keys only ever hold these characters: names are sanitised on upload). */
const KEY = /\b(?:workspaces|users)\/[A-Za-z0-9._\-/]+[A-Za-z0-9_-]/g;
const COPY_CONCURRENCY = 8;

export interface CloneOptions {
  sourceProjectId: string;
  targetWorkspaceId: string;
  targetUserId: string;
  /** Title of the copy (default: the original's). */
  title?: string | undefined;
  /** "This is me" characters of the sender become ordinary characters with their own copies of the photos. */
  convertLikenessOf?: string | null | undefined;
  /** A transfer keeps a paid watermark removal (it is the same project changing hands); copies don't. */
  keepWatermark?: boolean | undefined;
  /** Called while files copy (done of total). */
  onProgress?: ((done: number, total: number, bytes: number) => void | Promise<void>) | undefined;
  /** Decided before any file is copied, so a failed run can be cleaned up from outside. */
  onPlanned?: ((newProjectId: string) => void | Promise<void>) | undefined;
}

export interface CloneResult {
  newProjectId: string;
  files: number;
  bytes: number;
  /** Files the rows pointed to that no longer existed (skipped). */
  missing: number;
}

/** Every table pointing at a copied table must be classified, or the copy stops (fail-safe). */
export async function assertKnownTables(): Promise<void> {
  const rows = await sql<{ child: string; parent: string }[]>`
    SELECT DISTINCT cl.relname AS child, pl.relname AS parent
    FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_class pl ON pl.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE c.contype = 'f' AND n.nspname = 'public' AND pl.relname = ANY(${[...COPIED] as string[]})`;
  const unknown = rows.filter((row) => !(COPIED as readonly string[]).includes(row.child) && !LEFT_OUT.has(row.child));
  if (unknown.length) {
    const names = [...new Set(unknown.map((row) => `${row.child} → ${row.parent}`))].join(', ');
    logger.error({ names }, 'clone engine: unclassified tables reference projects');
    throw new AppError(500, 'INTERNAL_ERROR', `Copying projects is paused: the copy engine does not know about ${names} yet. The team has been told.`);
  }
}

/** The project's rows, table by table, as JSON text (one consistent snapshot). */
async function snapshot(projectId: string): Promise<Map<CopiedTable, string[]>> {
  const out = new Map<CopiedTable, string[]>();
  await sql.begin('isolation level repeatable read', async (tx) => {
    for (const table of COPIED) {
      const column = table === 'studio_projects' ? 'id' : 'project_id';
      const rows = await tx.unsafe<{ row: string }[]>(`SELECT row_to_json(t)::text AS row FROM "${table}" t WHERE "${column}" = $1`, [projectId]);
      out.set(
        table,
        rows.map((item) => item.row),
      );
    }
  });
  return out;
}

const shortHash = (value: string): string => createHash('sha1').update(value).digest('hex').slice(0, 12);
const baseName = (key: string): string => key.split('/').pop()!.slice(-60);

/** Copies one object server side, keeping its ledger kind (an uploaded song stays an upload). */
async function copyFile(from: string, to: string, bytes: number, kind: ObjectKind): Promise<boolean> {
  const bucket = env.CF_R2_BUCKET_NAME ?? '';
  try {
    await s3().send(new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${encodeURIComponent(from).replace(/%2F/g, '/')}`, Key: to }));
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NoSuchKey' || name === 'NotFound') return false;
    throw error;
  }
  await track(to, bytes, kind);
  return true;
}

async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
    }
  });
  await Promise.all(runners);
}

/**
 * Makes the copy. Idempotent from the outside: on any failure the half-made copy is purged and the
 * error is thrown, so the caller can simply run it again (a new copy with new ids).
 */
export async function cloneProject(options: CloneOptions): Promise<CloneResult> {
  await assertKnownTables();
  const [source] = await sql<{ id: string; workspaceId: string; kind: string; title: string; deletedAt: Date | null }[]>`
    SELECT id, workspace_id, kind, title, deleted_at FROM studio_projects WHERE id = ${options.sourceProjectId}`;
  if (!source || source.deletedAt) throw AppError.notFound('Project');
  if (source.kind === 'COMMERCIAL') throw AppError.badRequest('Ads belong to a company and its products, so they can’t be copied to another account yet.');

  const rows = await snapshot(source.id);
  const newProjectId = randomUUID();

  // The id map: every copied row's id, the project and the workspace.
  const ids = new Map<string, string>([
    [source.id, newProjectId],
    [source.workspaceId, options.targetWorkspaceId],
  ]);
  for (const [table, list] of rows) {
    if (table === 'studio_projects') continue;
    for (const text of list) {
      const id = (JSON.parse(text) as { id?: unknown }).id;
      if (typeof id === 'string' && !ids.has(id)) ids.set(id, randomUUID());
    }
  }
  const swapIds = (text: string): string => text.replace(UUID, (id) => ids.get(id.toLowerCase()) ?? id);

  const sourcePrefix = `workspaces/${source.workspaceId}/studio/${source.id}/`;
  const targetPrefix = `workspaces/${options.targetWorkspaceId}/studio/${newProjectId}/`;

  // Files: the project's folder, plus anything the rows point to outside it.
  const ledger = new Map(
    (await sql<{ key: string; kind: ObjectKind }[]>`SELECT key, kind FROM storage_objects WHERE key LIKE ${`${sourcePrefix}%`}`).map((row) => [row.key, row.kind]),
  );
  const files: { from: string; to: string; bytes: number; kind: ObjectKind }[] = [];
  for (const object of await listObjects(sourcePrefix)) {
    const to = swapIds(object.key);
    if (!to.startsWith(targetPrefix)) throw new AppError(500, 'INTERNAL_ERROR', `Unexpected file layout: ${object.key}`);
    files.push({ from: object.key, to, bytes: object.size, kind: ledger.get(object.key) ?? 'GENERATED' });
  }
  const rewrites = new Map<string, string>();
  const allText = [...rows.values()].flat().join('\n');
  for (const key of new Set(allText.match(KEY) ?? [])) {
    if (key.startsWith(sourcePrefix)) continue;
    let to: string;
    if (key.startsWith(`workspaces/${source.workspaceId}/`)) {
      to = swapIds(key);
      if (to === key) continue; // Same workspace and nothing project-specific in the path: shared as it is.
    } else if (key.startsWith('users/')) {
      // Personal files (uploads, likeness photos) of whoever used them: the copy gets its own.
      if (/^users\/[^/]+\/likeness\//.test(key) && key.split('/')[1] !== options.convertLikenessOf) continue;
      to = `${targetPrefix}handover/${shortHash(key)}-${baseName(key)}`;
    } else {
      continue;
    }
    const head = await headObject(key).catch(() => null);
    if (!head) continue;
    rewrites.set(key, to);
    files.push({ from: key, to, bytes: head.size, kind: 'GENERATED' });
  }
  // Longest first, so a key that is the start of another never cuts it in half.
  const ordered = [...rewrites.entries()].sort((a, b) => b[0].length - a[0].length);
  const remap = (text: string): string => {
    let out = text;
    for (const [from, to] of ordered) out = out.split(from).join(to);
    return swapIds(out);
  };

  const title = (options.title ?? source.title).slice(0, 120);
  // The project row, set up for its new owner and hidden (deleted_at) until the copy is complete.
  const now = new Date().toISOString();
  const project = JSON.parse(remap(rows.get('studio_projects')![0]!)) as Record<string, unknown>;
  Object.assign(project, {
    created_by_id: options.targetUserId,
    deleted_at: now,
    deleted_by_id: null,
    title,
    assembly_reservation_id: null,
    cancel_requested: false,
    cancel_keep: false,
    error: null,
    status: project['status'] === 'ASSEMBLING' ? 'DRAFT' : project['status'],
    watermark_removed_at: options.keepWatermark ? project['watermark_removed_at'] : null,
    watermark_removed_by_id: options.keepWatermark ? project['watermark_removed_by_id'] : null,
    created_at: now,
    updated_at: now,
  });
  // A version keeps pointing at its original only inside the same workspace (migration 067).
  if ('version_of' in project && options.targetWorkspaceId !== source.workspaceId) Object.assign(project, { version_of: null, version_label: null });

  await options.onPlanned?.(newProjectId);
  let created = false;
  try {
    // 1. The hidden project row first, so every copied file is counted to the new owner from the start.
    await insertRows('studio_projects', [JSON.stringify(project)], sql);
    created = true;

    // 2. Files, server side.
    let done = 0;
    let bytes = 0;
    const missing: string[] = [];
    await inParallel(files, COPY_CONCURRENCY, async (file) => {
      if (await copyFile(file.from, file.to, file.bytes, file.kind)) bytes += file.bytes;
      else missing.push(file.to);
      done += 1;
      if (done % 10 === 0 || done === files.length) await options.onProgress?.(done, files.length, bytes);
    });

    // 3. Every other row in one transaction; the copy appears only when all of it is in.
    await sql.begin(async (tx) => {
      for (const table of COPIED) {
        if (table === 'studio_projects') continue;
        const list = rows.get(table) ?? [];
        if (list.length) await insertRows(table, list.map(remap), tx);
      }
      // Billing holds and running work belong to the original.
      await tx`
        UPDATE studio_takes SET reservation_id = NULL, settled = true, fal_request = NULL,
          status = CASE WHEN status IN ${tx(ACTIVE_TAKE as string[])} THEN 'CANCELED' ELSE status END
        WHERE project_id = ${newProjectId}`;
      await tx`UPDATE mv_characters SET shared_from = NULL WHERE project_id = ${newProjectId}`;
      if (options.convertLikenessOf) {
        await tx`UPDATE mv_characters SET likeness_user_id = NULL WHERE project_id = ${newProjectId} AND likeness_user_id = ${options.convertLikenessOf}`;
      }
      await tx`UPDATE mv_character_photos SET reservation_id = NULL, status = CASE WHEN status IN ('QUEUED', 'RUNNING') THEN 'FAILED' ELSE status END WHERE project_id = ${newProjectId}`;
      await tx`UPDATE mv_clips SET reservation_id = NULL, status = CASE WHEN status IN ('QUEUED', 'RENDERING') THEN 'FAILED' ELSE status END WHERE project_id = ${newProjectId}`;
      await tx`UPDATE mv_prologues SET reservation_id = NULL, status = CASE WHEN status = 'FILMING' THEN 'PAUSED' ELSE status END WHERE project_id = ${newProjectId}`;
      await tx`
        UPDATE mv_projects SET auto_mode = false, sequence = NULL,
          god_mode = CASE WHEN god_mode ->> 'status' = 'RUNNING' THEN jsonb_set(god_mode, '{status}', '"STOPPED"') ELSE god_mode END
        WHERE project_id = ${newProjectId}`;
      // A take whose video vanished while copying (deleted meanwhile) is hidden and unpicked, never left broken.
      if (missing.length) {
        const lost = await tx<{ id: string }[]>`
          UPDATE studio_takes SET status = 'CANCELED' WHERE project_id = ${newProjectId} AND video_key = ANY(${missing}::text[]) RETURNING id`;
        if (lost.length) await tx`UPDATE studio_scenes SET selected_take_id = NULL, shot_approved_at = NULL WHERE project_id = ${newProjectId} AND selected_take_id = ANY(${lost.map((row) => row.id)}::uuid[])`;
        // An upload that never finished (no file in storage) belongs to the browser that started it: not copied as a dead row.
        await tx`DELETE FROM studio_assets WHERE project_id = ${newProjectId} AND status = 'PENDING' AND key = ANY(${missing}::text[])`;
      }
      await tx`UPDATE studio_projects SET deleted_at = NULL, updated_at = now() WHERE id = ${newProjectId}`;
    });
    logger.info({ source: source.id, newProjectId, files: done, bytes, missing: missing.length, target: options.targetWorkspaceId }, 'project cloned');
    return { newProjectId, files: done, bytes, missing: missing.length };
  } catch (error) {
    if (created) await purgeProject(newProjectId).catch((purgeError: unknown) => logger.warn({ err: purgeError, newProjectId }, 'half-made copy not purged'));
    throw error;
  }
}

/** Inserts rows of one table from JSON (every column, whatever the table looks like). */
async function insertRows(table: CopiedTable, rows: string[], tx: typeof sql | Tx): Promise<void> {
  // Batches keep each statement a sane size (scenes and takes carry long JSON).
  for (let index = 0; index < rows.length; index += 50) {
    const batch = `[${rows.slice(index, index + 50).join(',')}]`;
    // $1 goes as text (a json-typed parameter would be JSON-encoded again by the driver: one big string).
    await tx.unsafe(`INSERT INTO "${table}" SELECT * FROM json_populate_recordset(NULL::"${table}", $1::text::json)`, [batch]);
  }
}
