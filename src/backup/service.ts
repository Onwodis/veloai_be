/**
 * Cloud backup for local-first projects.
 *
 * A project is worked on the device first: the browser keeps an encrypted copy of every file it
 * plays (fe/public/vault), so playback and editing never wait on the cloud. Backing a project up
 * keeps its USEFUL files in the cloud as a restore point:
 *
 *   useful   uploads (songs, mixes, photos, clips), the picked take of each scene (its video,
 *            poster, keyframe), characters and their looks, the current lyric video, the
 *            current finished film, and anything this list doesn't recognise (when unsure, keep)
 *   working  everything else: takes that weren't picked, intermediate stage files, older renders
 *
 * A backup costs tokens for the NEW useful data it keeps (settings costs.backupPerGb, at least 1
 * when anything is new; nothing new, nothing to pay). The files count toward the account's cloud
 * storage as before. Pushing a project and sharing it (links, the live showcase, sending it to
 * another account) need a backup: the people it goes to rely on the cloud copy.
 *
 * Backups are the user's call. The app suggests one after significant changes (new or removed
 * useful files, edits since the last backup) and, with backup on, reminds quietly every 5 minutes.
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { workspaceAccess } from '../commercials/companies.js';
import { env } from '../config/env.js';
import { charged } from '../musicvideo/service.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { readUrl } from '../services/storage.service.js';
import { actionMessage } from '../contributions/actionMessage.js';

const GB = 1024 ** 3;

interface ProjectRow {
  id: string;
  workspaceId: string;
  title: string;
  backupEnabled: boolean;
  backupAt: Date | null;
  updatedAt: Date;
  outputKey: string | null;
  thumbKey: string | null;
}

interface BackupRow {
  id: string;
  createdAt: Date;
  createdBy: string | null;
  files: number;
  bytes: string;
  bytesNew: string;
  tokens: number;
  manifest: { k: string; b: number }[];
}

export interface FileEntry {
  key: string;
  bytes: number;
  createdAt: Date;
}

async function load(workspaceId: string, projectId: string): Promise<ProjectRow> {
  const [row] = await sql<ProjectRow[]>`
    SELECT id, workspace_id, title, backup_enabled, backup_at, updated_at, output_key, thumb_key
    FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId}`;
  if (!row) throw AppError.notFound('Project');
  return row;
}

/** The folders a project's files live in (studio projects, and the older reel projects). */
const prefixesOf = (project: Pick<ProjectRow, 'id' | 'workspaceId'>): string[] => [`workspaces/${project.workspaceId}/studio/${project.id}/`, `workspaces/${project.workspaceId}/projects/${project.id}/`];

/** Files a scene's picked take keeps (the rest of a take's folder is working material). */
const TAKE_FILES = new Set(['video.mp4', 'thumb.jpg', 'keyframe.png', 'frame.png']);

/**
 * Every file the project has in the cloud, split into useful (kept by a backup) and working.
 * From the storage ledger (one row per stored file, written by every upload and render).
 */
export async function projectFiles(project: Pick<ProjectRow, 'id' | 'workspaceId' | 'outputKey' | 'thumbKey'>): Promise<{ useful: FileEntry[]; working: FileEntry[] }> {
  const files: FileEntry[] = [];
  for (const prefix of prefixesOf(project)) {
    // A key range (not LIKE): uses the primary key's index whatever the collation.
    files.push(...(await sql<FileEntry[]>`SELECT key, bytes::float8 AS bytes, created_at FROM storage_objects WHERE key >= ${prefix} AND key < ${`${prefix}￿`}`));
  }
  const [picked, lyric] = await Promise.all([
    sql<{ takeId: string }[]>`SELECT selected_take_id AS take_id FROM studio_scenes WHERE project_id = ${project.id} AND selected_take_id IS NOT NULL`,
    sql<{ key: string | null; thumbKey: string | null }[]>`
      SELECT lyric_video->'output'->>'key' AS key, lyric_video->'output'->>'thumbKey' AS thumb_key FROM mv_projects WHERE project_id = ${project.id}`.catch(() => []),
  ]);
  const pickedTakes = new Set(picked.map((row) => row.takeId));
  const currentLyric = new Set([lyric[0]?.key, lyric[0]?.thumbKey].filter((key): key is string => Boolean(key)));
  const currentFinal = new Set([project.outputKey, project.thumbKey].filter((key): key is string => Boolean(key)));
  const useful: FileEntry[] = [];
  const working: FileEntry[] = [];
  for (const file of files) {
    const take = /\/takes\/([0-9a-f-]{36})\/([^/]+)$/.exec(file.key);
    let keep = true;
    if (take) keep = pickedTakes.has(take[1]!) && TAKE_FILES.has(take[2]!);
    else if (file.key.includes('/final/')) keep = currentFinal.has(file.key);
    else if (file.key.includes('/lyric-video/')) keep = currentLyric.has(file.key);
    (keep ? useful : working).push({ ...file, bytes: Number(file.bytes) });
  }
  return { useful, working };
}

async function lastBackup(projectId: string): Promise<BackupRow | null> {
  const [row] = await sql<BackupRow[]>`SELECT * FROM project_backups WHERE project_id = ${projectId} ORDER BY created_at DESC LIMIT 1`;
  return row ?? null;
}

/** What changed since the last backup (a project backed up before local-first has no manifest: its baseline is the time). */
function pendingOf(project: ProjectRow, useful: FileEntry[], last: BackupRow | null) {
  const before = last ? new Map(last.manifest.map((file) => [file.k, file.b])) : null;
  const baseline = project.backupAt;
  const added = useful.filter((file) => (before ? !before.has(file.key) : !baseline || file.createdAt > baseline));
  const present = new Set(useful.map((file) => file.key));
  const removed = before ? [...before.keys()].filter((key) => !present.has(key)).length : 0;
  const edited = Boolean(baseline && project.updatedAt > baseline);
  const newBytes = added.reduce((sum, file) => sum + file.bytes, 0);
  return { newFiles: added.length, newBytes, removedFiles: removed, edited, significant: !baseline || added.length > 0 || removed > 0 || edited };
}

/** Tokens to back up `bytes` of new data (at least 1 when there is any). */
async function feeFor(bytes: number): Promise<{ tokens: number; perGb: number }> {
  const perGb = (await getStudioSettings()).costs.backupPerGb;
  return { tokens: bytes > 0 && perGb > 0 ? Math.max(1, Math.ceil((bytes / GB) * perGb)) : 0, perGb };
}

/** The project's backup state, what changed since, and what backing up now would cost. */
export async function backupStatus(auth: AuthContext, workspaceId: string, projectId: string) {
  await workspaceAccess(auth, workspaceId, false);
  const project = await load(workspaceId, projectId);
  const [{ useful, working }, last, history] = await Promise.all([
    projectFiles(project),
    lastBackup(projectId),
    sql<{ createdAt: Date; files: number; bytes: string; bytesNew: string; tokens: number; by: string | null; message: string }[]>`
      SELECT b.created_at, b.files, b.bytes::text, b.bytes_new::text, b.tokens, u.display_name AS by, b.message
      FROM project_backups b LEFT JOIN users u ON u.id = b.created_by WHERE b.project_id = ${projectId} ORDER BY b.created_at DESC LIMIT 5`,
  ]);
  const pending = pendingOf(project, useful, last);
  const fee = await feeFor(pending.newBytes);
  return {
    enabled: project.backupEnabled,
    /** Push and share work only when this is true. */
    backedUp: project.backupEnabled && project.backupAt !== null,
    lastBackupAt: project.backupAt?.toISOString() ?? null,
    useful: { files: useful.length, bytes: useful.reduce((sum, file) => sum + file.bytes, 0) },
    working: { files: working.length, bytes: working.reduce((sum, file) => sum + file.bytes, 0) },
    pending,
    /** Tokens "Back up now" would cost. */
    fee: fee.tokens,
    perGbTokens: fee.perGb,
    history: history.map((row) => ({ at: row.createdAt.toISOString(), files: row.files, bytes: Number(row.bytes), bytesNew: Number(row.bytesNew), tokens: row.tokens, by: row.by, message: row.message || null })),
  };
}

/** Backup on / off. Off keeps every file where it is; pushing and sharing stop until it's back on. */
export async function setBackup(auth: AuthContext, workspaceId: string, projectId: string, enabled: boolean) {
  await workspaceAccess(auth, workspaceId, true);
  await load(workspaceId, projectId);
  await sql`UPDATE studio_projects SET backup_enabled = ${enabled} WHERE id = ${projectId}`;
  logger.info({ projectId, enabled, by: auth.userId }, 'cloud backup switched');
  return backupStatus(auth, workspaceId, projectId);
}

/** Backs the project up now (turning backup on if it was off): the useful files become the restore point. */
export async function backupNow(auth: AuthContext, workspaceId: string, projectId: string, timeZone?: string) {
  await workspaceAccess(auth, workspaceId, true);
  const project = await load(workspaceId, projectId);
  const { useful } = await projectFiles(project);
  const last = await lastBackup(projectId);
  const pending = pendingOf(project, useful, last);
  if (project.backupEnabled && project.backupAt && !pending.significant) throw AppError.badRequest('Already backed up: nothing has changed since the last backup.');
  const { tokens } = await feeFor(pending.newBytes);
  const bytes = useful.reduce((sum, file) => sum + file.bytes, 0);
  // What this restore point holds: the last thing done since the previous one, and when.
  const message = await actionMessage(projectId, {
    since: last?.createdAt ?? null,
    fallback: pending.newBytes > 0 ? `${formatBytes(pending.newBytes)} of new work` : 'Backed up the project',
    timeZone: timeZone ?? null,
  });
  const record = async (): Promise<void> => {
    await sql.begin(async (tx) => {
      // One backup at a time per project (two tabs pressing at once write one row, not two).
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`backup:${projectId}`}))`;
      await tx`
        INSERT INTO project_backups (project_id, workspace_id, created_by, files, bytes, bytes_new, tokens, manifest, message)
        VALUES (${projectId}, ${workspaceId}, ${auth.userId}, ${useful.length}, ${bytes}, ${pending.newBytes}, ${tokens}, ${json(useful.map((file) => ({ k: file.key, b: file.bytes })))}, ${message})`;
      await tx`UPDATE studio_projects SET backup_enabled = true, backup_at = now() WHERE id = ${projectId}`;
    });
  };
  if (tokens > 0) await charged(auth, workspaceId, projectId, 'CLOUD_BACKUP', tokens, `Cloud backup · ${project.title.slice(0, 50)}: ${formatBytes(pending.newBytes)} new`, record);
  else await record();
  logger.info({ projectId, files: useful.length, bytes, newBytes: pending.newBytes, tokens, message }, 'project backed up');
  return backupStatus(auth, workspaceId, projectId);
}

/** Backup state for several projects at once (the project lists: what can be pulled to this device). */
export async function backupSummaries(auth: AuthContext, workspaceId: string, projectIds: string[]) {
  await workspaceAccess(auth, workspaceId, false);
  if (!projectIds.length) return { projects: [] };
  const rows = await sql<{ id: string; title: string; backupEnabled: boolean; backupAt: Date | null; bytes: string | null }[]>`
    SELECT p.id, p.title, p.backup_enabled, p.backup_at, b.bytes::text
    FROM studio_projects p
    LEFT JOIN LATERAL (SELECT bytes FROM project_backups WHERE project_id = p.id ORDER BY created_at DESC LIMIT 1) b ON true
    WHERE p.workspace_id = ${workspaceId} AND p.id = ANY(${projectIds}::uuid[]) AND p.deleted_at IS NULL`;
  return {
    projects: rows.map((row) => ({
      projectId: row.id,
      title: row.title,
      enabled: row.backupEnabled,
      backedUp: row.backupEnabled && row.backupAt !== null,
      lastBackupAt: row.backupAt?.toISOString() ?? null,
      /** Size of the last backup (null for a project backed up before backups were recorded). */
      bytes: row.bytes === null ? null : Number(row.bytes),
    })),
  };
}

/**
 * What pulling a backed-up project to a device downloads: its useful files, at the addresses the
 * device keeps copies of (the media the editor plays). Working files stream on demand instead.
 */
export async function backupFiles(auth: AuthContext, workspaceId: string, projectId: string) {
  await workspaceAccess(auth, workspaceId, false);
  const project = await load(workspaceId, projectId);
  if (!project.backupEnabled || !project.backupAt) throw new AppError(409, 'BACKUP_REQUIRED', 'This project isn’t backed up to the cloud, so there is nothing to pull. Open it on the device it was made on and back it up there.', { projectId });
  const { useful } = await projectFiles(project);
  const files = await Promise.all(useful.map(async (file) => ({ url: await readUrl(file.key), bytes: file.bytes })));
  return { files, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

/* ------------------------------------------------------------- local folder */

const UUID_IN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** A name safe on every desktop file system (no separators or reserved characters, not too long). */
const safeName = (value: string): string =>
  value
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80) || 'untitled';
/** A storage file name made readable: ids shortened to 8 characters. */
const shortIds = (name: string): string => name.replace(UUID_IN, (id) => id.slice(0, 8));

/**
 * The project's files laid out as a folder people can open in an editor (Premiere, Resolve, CapCut):
 *   Song and uploads   Uploads/…
 *   Cast               Cast/<character>/…
 *   Scenes             Scenes/Scene 03/video.mp4 (the picked take), Scenes/Scene 03/Other takes/<take>/… (scope all)
 *   Film               Film/…, Lyric video/…, Cold open/…, Clips/…, and Other/… for anything not recognised
 * scope useful: what a backup keeps (the picked takes, the current film); all: every file, working material too.
 * Read-only: the links are the usual read links, the browser copies them into the folder the person picked.
 */
export async function folderFiles(auth: AuthContext, workspaceId: string, projectId: string, scope: 'useful' | 'all') {
  await workspaceAccess(auth, workspaceId, false);
  const project = await load(workspaceId, projectId);
  const [{ useful, working }, takes, cast] = await Promise.all([
    projectFiles(project),
    sql<{ id: string; position: number; picked: boolean }[]>`
      SELECT t.id, s.position, (s.selected_take_id = t.id) AS picked FROM studio_takes t JOIN studio_scenes s ON s.id = t.scene_id WHERE t.project_id = ${projectId}`,
    sql<{ id: string; name: string }[]>`SELECT id, name FROM mv_characters WHERE project_id = ${projectId}`.catch(() => []),
  ]);
  const takeOf = new Map(takes.map((take) => [take.id, take]));
  const positions = [...new Set(takes.map((take) => take.position))].sort((a, b) => a - b);
  const sceneNumber = (position: number): string => String(positions.indexOf(position) + 1).padStart(2, '0');
  const castOf = new Map(cast.map((member) => [member.id, safeName(member.name)]));

  const pathOf = (key: string): string => {
    const rest = key.replace(/^workspaces\/[^/]+\/(?:studio|projects)\/[^/]+\//, '');
    const parts = rest.split('/');
    const [head = '', second = ''] = parts;
    const tail = (from: number): string => parts.slice(from).map((part) => safeName(shortIds(part))).join('/');
    if (head === 'takes' && parts.length >= 3) {
      const take = takeOf.get(second);
      if (!take) return `Other/Takes/${second.slice(0, 8)}/${tail(2)}`;
      const scene = `Scenes/Scene ${sceneNumber(take.position)}`;
      return take.picked ? `${scene}/${tail(2)}` : `${scene}/Other takes/${second.slice(0, 8)}/${tail(2)}`;
    }
    if (head === 'assets' && parts.length === 2) return `Uploads/${safeName(second.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, ''))}`;
    if (head === 'characters' && parts.length >= 3) return `Cast/${castOf.get(second) ?? second.slice(0, 8)}/${tail(2)}`;
    const top: Record<string, string> = { final: 'Film', 'lyric-video': 'Lyric video', prologue: 'Cold open', clips: 'Clips' };
    return top[head] ? `${top[head]}/${tail(1)}` : `Other/${tail(0)}`;
  };

  const chosen = scope === 'all' ? [...useful, ...working] : useful;
  const taken = new Set<string>();
  const files = await Promise.all(
    chosen
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((file) => {
        let path = pathOf(file.key);
        // Two uploads with the same name: the second keeps a short id so neither is overwritten.
        if (taken.has(path.toLowerCase())) path = path.replace(/([^/]*?)(\.[^./]*)?$/, (_whole, name: string, ext = '') => `${name} (${file.key.split('/').pop()!.slice(0, 8)})${ext}`);
        taken.add(path.toLowerCase());
        return { path, bytes: file.bytes, key: file.key };
      })
      .map(async (file) => ({ path: file.path, bytes: file.bytes, url: await readUrl(file.key) })),
  );
  return { title: safeName(project.title), scope, files, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

/** True when the project may be pushed and shared. */
export async function isBackedUp(projectId: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`SELECT (backup_enabled AND backup_at IS NOT NULL) AS ok FROM studio_projects WHERE id = ${projectId}`;
  // Not a studio project (older kinds): backup doesn't apply.
  return row ? row.ok : true;
}

/** Refuses an action that hands the project to other people when it isn't backed up. */
export async function requireBackup(projectId: string, action: string): Promise<void> {
  if (await isBackedUp(projectId)) return;
  throw new AppError(409, 'BACKUP_REQUIRED', `Back this project up to the cloud to ${action}: the people you share it with work from the cloud copy. Turn on cloud backup in the project's header, then try again.`, { projectId });
}

function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The public media origins the browser's device copy (service worker) keeps files from: the bucket's
 * public URL, then its earlier ones (copies saved under those are still found after a move).
 */
export function deviceConfig() {
  const origins: string[] = [];
  const publicUrl = env.CF_R2_PUBLIC_URL;
  if (publicUrl) {
    for (const url of [publicUrl, ...(env.CF_R2_PREVIOUS_PUBLIC_URLS ?? [])]) {
      try {
        const origin = new URL(url).origin;
        if (!origins.includes(origin)) origins.push(origin);
      } catch {
        // A malformed public URL means no device copies, nothing worse.
      }
    }
  }
  return { mediaOrigins: origins };
}
