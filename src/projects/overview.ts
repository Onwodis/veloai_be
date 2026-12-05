/**
 * A project at a glance, for its ⋯ menu (any kind; music videos get their stages):
 *
 *   rename      the title only (allowed even while the film is assembling)
 *   overview    progress (stages, scenes filmed, takes), timeline (every checkpoint and cloud
 *               backup, with its message), logs (edits, takes filmed or failed, checkpoints,
 *               backups, exports: who and when), notes, size and backup state
 *   notes       short notes anyone on the project can read; the author (or workspace owner) removes them
 *   deletion    what deleting it means, in numbers, before it goes to the bin
 */
import { z } from 'zod';
import { workspaceAccess } from '../commercials/companies.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { STAGE_LABEL, STAGES, type Stage } from '../musicvideo/service.js';
import { requireMembership } from '../services/workspace.service.js';
import { sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { getBinDays } from './binSettings.js';
import { kindLabel } from './names.js';

export const renameSchema = z.strictObject({ title: z.string().trim().min(1).max(120) });
export const noteSchema = z.strictObject({ text: z.string().trim().min(1).max(500) });

interface Row {
  id: string;
  workspaceId: string;
  title: string;
  kind: string;
  status: string;
  createdById: string | null;
  ownerName: string | null;
  createdAt: Date;
  updatedAt: Date;
  outputKey: string | null;
  finishedAt: Date | null;
  backupEnabled: boolean | null;
  backupAt: Date | null;
}

async function load(auth: AuthContext, workspaceId: string, projectId: string, write: boolean): Promise<Row> {
  await workspaceAccess(auth, workspaceId, write);
  const [row] = await sql<Row[]>`
    SELECT p.id, p.workspace_id, p.title, p.kind, p.status, p.created_by_id, u.display_name AS owner_name, p.created_at, p.updated_at,
      p.output_key, p.finished_at, p.backup_enabled, p.backup_at
    FROM studio_projects p LEFT JOIN users u ON u.id = p.created_by_id
    WHERE p.id = ${projectId} AND p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL`;
  if (!row) throw AppError.notFound('Project');
  return row;
}

const prefix = (row: Pick<Row, 'workspaceId' | 'id'>): string => `workspaces/${row.workspaceId}/studio/${row.id}/`;

async function storage(row: Row): Promise<{ bytes: number; files: number }> {
  const [size] = await sql<{ bytes: string | null; files: string }[]>`
    SELECT COALESCE(sum(bytes), 0)::text AS bytes, count(*)::text AS files FROM storage_objects WHERE key LIKE ${`${prefix(row)}%`}`;
  return { bytes: Number(size?.bytes ?? 0), files: Number(size?.files ?? 0) };
}

export async function renameProject(auth: AuthContext, workspaceId: string, projectId: string, title: string) {
  await load(auth, workspaceId, projectId, true);
  await sql`UPDATE studio_projects SET title = ${title}, updated_at = now() WHERE id = ${projectId}`;
  logger.info({ projectId, by: auth.userId }, 'project renamed');
  return { id: projectId, title };
}

export async function projectOverview(auth: AuthContext, workspaceId: string, projectId: string) {
  const row = await load(auth, workspaceId, projectId, false);
  const [mv] = row.kind === 'MUSIC_VIDEO' ? await sql<{ stage: Stage }[]>`SELECT stage FROM mv_projects WHERE project_id = ${projectId}` : [];
  const [scenes] = await sql<{ total: string; filmed: string; approved: string }[]>`
    SELECT count(*)::text AS total, count(selected_take_id)::text AS filmed, count(approved_at)::text AS approved FROM studio_scenes WHERE project_id = ${projectId}`;
  const [takes] = await sql<{ ready: string; failed: string; running: string }[]>`
    SELECT count(*) FILTER (WHERE status = 'READY')::text AS ready, count(*) FILTER (WHERE status = 'FAILED')::text AS failed,
      count(*) FILTER (WHERE status IN ('QUEUED', 'KEYFRAME', 'ANIMATING', 'LIPSYNC', 'STORING'))::text AS running
    FROM studio_takes WHERE project_id = ${projectId}`;
  const [cast] = row.kind === 'MUSIC_VIDEO' ? await sql<{ count: string }[]>`SELECT count(*)::text AS count FROM mv_characters WHERE project_id = ${projectId}` : [];
  const stage = mv?.stage ?? null;
  const at = stage ? STAGES.indexOf(stage) : -1;

  // The timeline: checkpoints (pushes) and cloud backups, newest first.
  const pushes = await sql<{ id: string; kind: string; message: string; summary: string; status: string; createdAt: Date; author: string | null }[]>`
    SELECT p.id, p.kind, p.message, p.summary, p.status, p.created_at, u.display_name AS author
    FROM project_pushes p LEFT JOIN users u ON u.id = p.author_id WHERE p.project_id = ${projectId} ORDER BY p.created_at DESC LIMIT 60`;
  const backups = await sql<{ id: string; message: string | null; files: number; bytes: string; createdAt: Date; author: string | null }[]>`
    SELECT b.id, b.message, b.files, b.bytes::text AS bytes, b.created_at, u.display_name AS author
    FROM project_backups b LEFT JOIN users u ON u.id = b.created_by WHERE b.project_id = ${projectId} ORDER BY b.created_at DESC LIMIT 60`.catch(() => []);
  const timeline = [
    ...pushes.map((push) => ({
      id: push.id,
      type: 'CHECKPOINT' as const,
      kind: push.kind,
      title: push.message || push.summary,
      detail: push.message ? push.summary : '',
      status: push.status,
      by: push.author ?? 'A teammate',
      at: push.createdAt.toISOString(),
      restorable: push.status !== 'REVERTED',
    })),
    ...backups.map((backup) => ({
      id: backup.id,
      type: 'BACKUP' as const,
      kind: 'BACKUP',
      title: backup.message || 'Cloud backup',
      detail: `${backup.files} file${backup.files === 1 ? '' : 's'} · ${Math.round(Number(backup.bytes) / 1024 / 1024)} MB kept`,
      status: 'KEPT',
      by: backup.author ?? 'Automatic',
      at: backup.createdAt.toISOString(),
      restorable: false,
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  // The log: edits, takes, checkpoints, backups and the film, newest first.
  const edits = await sql<{ label: string; createdAt: Date; author: string | null }[]>`
    SELECT e.label, e.created_at, u.display_name AS author FROM project_undo e LEFT JOIN users u ON u.id = e.user_id
    WHERE e.project_id = ${projectId} AND e.label NOT IN ('', 'Opened', 'No changes') ORDER BY e.id DESC LIMIT 80`;
  const takeLog = await sql<{ status: string; position: number; error: string | null; at: Date }[]>`
    SELECT t.status, s.position, t.error, COALESCE(t.finished_at, t.created_at) AS at FROM studio_takes t JOIN studio_scenes s ON s.id = t.scene_id
    WHERE t.project_id = ${projectId} AND t.status IN ('READY', 'FAILED', 'CANCELED') ORDER BY COALESCE(t.finished_at, t.created_at) DESC LIMIT 60`;
  const logs = [
    ...edits.map((edit) => ({ type: 'EDIT' as const, text: edit.label, by: edit.author, at: edit.createdAt.toISOString() })),
    ...takeLog.map((take) => ({
      type: take.status === 'READY' ? ('FILMED' as const) : ('FAILED' as const),
      text: take.status === 'READY' ? `Scene ${take.position + 1} filmed` : take.status === 'FAILED' ? `Scene ${take.position + 1} failed${take.error ? `: ${take.error.slice(0, 140)}` : ''}` : `Scene ${take.position + 1} take cancelled`,
      by: null,
      at: take.at.toISOString(),
    })),
    ...timeline.map((item) => ({ type: item.type, text: item.title, by: item.by, at: item.at })),
    ...(row.outputKey && row.finishedAt ? [{ type: 'EXPORT' as const, text: 'The film was exported', by: null, at: row.finishedAt.toISOString() }] : []),
    { type: 'CREATED' as const, text: `Project created`, by: row.ownerName, at: row.createdAt.toISOString() },
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 150);

  return {
    project: {
      id: row.id,
      title: row.title,
      kind: row.kind,
      kindLabel: kindLabel(row.kind),
      status: row.status,
      owner: row.ownerName,
      mine: row.createdById === auth.userId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      backup: { enabled: Boolean(row.backupEnabled), at: row.backupAt?.toISOString() ?? null },
      ...(await storage(row)),
    },
    progress: {
      stages: stage ? STAGES.map((key, index) => ({ key, label: STAGE_LABEL[key], state: index < at ? ('done' as const) : index === at ? ('current' as const) : ('todo' as const) })) : [],
      stageLabel: stage ? STAGE_LABEL[stage] : null,
      percent: stage ? Math.round(((at + (row.outputKey ? 1 : 0.5)) / STAGES.length) * 100) : row.outputKey ? 100 : 0,
      scenes: { total: Number(scenes?.total ?? 0), filmed: Number(scenes?.filmed ?? 0), approved: Number(scenes?.approved ?? 0) },
      takes: { ready: Number(takes?.ready ?? 0), failed: Number(takes?.failed ?? 0), running: Number(takes?.running ?? 0) },
      cast: cast ? Number(cast.count) : null,
      exported: Boolean(row.outputKey),
    },
    timeline,
    logs,
    notes: await notesOf(auth, projectId),
  };
}

async function notesOf(auth: AuthContext, projectId: string) {
  const rows = await sql<{ id: string; text: string; authorId: string; author: string | null; createdAt: Date }[]>`
    SELECT n.id, n.text, n.author_id, u.display_name AS author, n.created_at FROM project_notes n LEFT JOIN users u ON u.id = n.author_id
    WHERE n.project_id = ${projectId} ORDER BY n.created_at DESC LIMIT 100`;
  return rows.map((note) => ({ id: note.id, text: note.text, author: note.author ?? 'A teammate', mine: note.authorId === auth.userId, at: note.createdAt.toISOString() }));
}

export async function addNote(auth: AuthContext, workspaceId: string, projectId: string, text: string) {
  await load(auth, workspaceId, projectId, true);
  const [count] = await sql<{ count: string }[]>`SELECT count(*)::text AS count FROM project_notes WHERE project_id = ${projectId}`;
  if (Number(count?.count ?? 0) >= 100) throw AppError.badRequest('This project has 100 notes: remove a few old ones first.');
  await sql`INSERT INTO project_notes (project_id, author_id, text) VALUES (${projectId}, ${auth.userId}, ${text})`;
  return { notes: await notesOf(auth, projectId) };
}

export async function deleteNote(auth: AuthContext, workspaceId: string, projectId: string, noteId: string) {
  await load(auth, workspaceId, projectId, true);
  const [note] = await sql<{ authorId: string }[]>`SELECT author_id FROM project_notes WHERE id = ${noteId} AND project_id = ${projectId}`;
  if (!note) throw AppError.notFound('Note');
  if (note.authorId !== auth.userId && auth.role !== 'SUPER_ADMIN') {
    const role = await requireMembership(auth.userId, workspaceId);
    if (role !== 'OWNER') throw AppError.forbidden('Only the person who wrote a note (or the workspace owner) can remove it.');
  }
  await sql`DELETE FROM project_notes WHERE id = ${noteId}`;
  return { notes: await notesOf(auth, projectId) };
}

/** What deleting the project means, in numbers (the delete page). */
export async function deletionImpact(auth: AuthContext, workspaceId: string, projectId: string) {
  const row = await load(auth, workspaceId, projectId, true);
  const count = async (query: Promise<{ count: string }[]>): Promise<number> => Number((await query.catch(() => [{ count: '0' }]))[0]?.count ?? 0);
  const [scenes, takes, characters, backups, checkpoints, links, notes, captures, clips] = await Promise.all([
    count(sql`SELECT count(*)::text AS count FROM studio_scenes WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM studio_takes WHERE project_id = ${projectId} AND status = 'READY'`),
    count(sql`SELECT count(*)::text AS count FROM mv_characters WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM project_backups WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM project_pushes WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM share_links WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM project_notes WHERE project_id = ${projectId}`),
    count(sql`SELECT count(*)::text AS count FROM mv_captures WHERE project_id = ${projectId} AND status IN ('OPEN', 'REVIEWING')`),
    count(sql`SELECT count(*)::text AS count FROM mv_clips WHERE project_id = ${projectId} AND status = 'READY'`),
  ]);
  const [members] = await sql<{ count: string }[]>`SELECT count(*)::text AS count FROM workspace_members WHERE workspace_id = ${workspaceId}`.catch(() => [{ count: '1' }]);
  return {
    project: { id: row.id, title: row.title, kind: row.kind, kindLabel: kindLabel(row.kind), status: row.status, mine: row.createdById === auth.userId },
    storage: await storage(row),
    counts: { scenes, takes, characters, backups, checkpoints, links, notes, captures, clips, exported: Boolean(row.outputKey) },
    teammates: Math.max(0, Number(members?.count ?? 1) - 1),
    running: row.status === 'ASSEMBLING' || (await count(sql`SELECT count(*)::text AS count FROM studio_takes WHERE project_id = ${projectId} AND status IN ('QUEUED', 'KEYFRAME', 'ANIMATING', 'LIPSYNC', 'STORING')`)) > 0,
    binDays: await getBinDays(),
  };
}
