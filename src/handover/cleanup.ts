/**
 * "Remove unused files" for one project: frees storage without ever breaking the project.
 *
 * Safe by construction: a file is only removed when it matches a known, safe pattern AND nothing
 * points at it. "Points at it" means its key or its id appears anywhere in the project's data: the
 * project, scenes, takes, cast, photos, clips, cold open, messages, public links, upload links, and
 * every undo / redo and checkpoint snapshot (so Undo, Redo and Restore never land on a missing file).
 * Files with an unknown layout, and anything written in the last hour (work in flight), are kept.
 *
 *   alternates  finished videos nobody picked. Every scene keeps its picked video (in or out of the
 *               video: undo can bring a scene back), a scene with no pick keeps its newest video, and
 *               a video a picked edit was made from, or a public link shows, stays.
 *   failed      leftovers of failed or stopped videos that can't be resumed
 *   resumable   failed videos that can still be resumed for free (their paid first frame / results):
 *               off unless chosen, since resuming needs them
 *   photos      photo-shoot pictures no character or scene uses
 *   orphans     files nothing points at any more: old master renders, deleted scenes' / characters' /
 *               clips' files, engine scratch frames, stale caches
 * The plan is a dry run (nothing changes); running it recomputes the plan first (never trusts a
 * list from the browser), then removes only the chosen categories. Videos are hidden, not erased
 * from the ledger (status CANCELED), exactly like deleting a take by hand.
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { workspaceAccess } from '../commercials/companies.js';
import { deleteObject, deletePrefix, listObjects } from '../services/storage.service.js';
import { storageStatus, type StorageStatus } from '../storage/service.js';
import { sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { busyReasons } from './busy.js';

export const CLEANUP_CATEGORIES = ['alternates', 'failed', 'resumable', 'photos', 'orphans'] as const;
export type CleanupCategory = (typeof CLEANUP_CATEGORIES)[number];

const INFO: Record<CleanupCategory, { label: string; description: string; defaultOn: boolean }> = {
  alternates: {
    label: 'Videos you didn’t pick',
    description: 'Other versions of scenes that already have a picked video. Every scene keeps its picked video (and a scene with no pick keeps its newest).',
    defaultOn: true,
  },
  failed: { label: 'Failed and stopped videos', description: 'What is left of videos that failed or were stopped and can’t be resumed.', defaultOn: true },
  resumable: {
    label: 'Failed videos you could still resume',
    description: 'Resuming these is free because their paid first frame or results are saved. Remove them only if you won’t resume them.',
    defaultOn: false,
  },
  photos: { label: 'Unused photo-shoot pictures', description: 'Pictures from character photo shoots that no character or scene uses.', defaultOn: true },
  orphans: {
    label: 'Leftover files',
    description: 'Files nothing points at any more: older renders of the master and cold open, files of deleted scenes, characters and clips, engine scratch frames.',
    defaultOn: true,
  },
};

/** Not touched if written this recently (a job may be writing it right now). */
const FRESH_MS = 60 * 60_000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

interface Item {
  /** A whole folder (prefix ending in /) or one file. */
  key: string;
  bytes: number;
  files: number;
  /** A take to hide (CANCELED) or a photo row to delete, with the files. */
  takeId?: string;
  photoId?: string;
  label: string;
}

interface Plan {
  projectBytes: number;
  categories: Record<CleanupCategory, Item[]>;
}

async function projectRow(workspaceId: string, projectId: string) {
  const [row] = await sql<{ id: string; workspaceId: string; kind: string; deletedAt: Date | null }[]>`
    SELECT id, workspace_id, kind, deleted_at FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId}`;
  if (!row || row.deletedAt) throw AppError.notFound('Project');
  return row;
}

/**
 * Every piece of text the project's data holds, to find what points at a file or a video:
 *   others  every row except the takes, plus undo / redo and checkpoint snapshots, live public
 *           links and character-share records (a take mentioned here is in use)
 *   takes   the takes' own rows (their specs name first frames, identity photos, edit sources)
 */
async function referenceText(projectId: string): Promise<{ others: string; takes: string }> {
  const [others, takes] = await Promise.all([
    sql<{ text: string }[]>`
      SELECT row_to_json(p)::text AS text FROM studio_projects p WHERE p.id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_projects t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM studio_assets t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_characters t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_character_photos t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM studio_scenes t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_messages t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_clips t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_prologues t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_remixes t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM ad_projects t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM mv_intake_links t WHERE t.project_id = ${projectId}
      UNION ALL SELECT row_to_json(t)::text FROM share_links t WHERE t.project_id = ${projectId} AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now())
      UNION ALL SELECT snapshot::text FROM project_undo WHERE project_id = ${projectId}
      UNION ALL SELECT snapshot::text FROM project_pushes WHERE project_id = ${projectId}
      UNION ALL SELECT COALESCE(previous_state::text, '') FROM mv_character_shares WHERE source_project_id = ${projectId} OR redeemed_project_id = ${projectId}`,
    sql<{ text: string }[]>`SELECT row_to_json(t)::text AS text FROM studio_takes t WHERE t.project_id = ${projectId}`,
  ]);
  return { others: others.map((part) => part.text).join('\n'), takes: takes.map((part) => part.text).join('\n') };
}

const occurrences = (haystack: string, needle: string): number => (needle ? haystack.split(needle).length - 1 : 0);
/** Caches stored beside a file (the vocal stem of a mix, an upscaled reference photo): kept while that file is used. */
const CACHE_SUFFIXES = ['.vocals.wav', '.ref.jpg', '.pending.json'];

interface TakeInfo {
  id: string;
  sceneId: string;
  status: string;
  videoKey: string | null;
  keyframeKey: string | null;
  hasOutputs: boolean;
  editSource: string | null;
  createdAt: Date;
}

export async function buildPlan(projectId: string, workspaceId: string): Promise<Plan> {
  const base = `workspaces/${workspaceId}/studio/${projectId}/`;
  const [objects, refs, takes, scenes, photos, characters, assets, clips, intake] = await Promise.all([
    listObjects(base),
    referenceText(projectId),
    sql<TakeInfo[]>`
      SELECT id, scene_id, status, video_key, keyframe_key, outputs <> '{}'::jsonb AS has_outputs, spec -> 'edit' ->> 'sourceVideoKey' AS edit_source, created_at
      FROM studio_takes WHERE project_id = ${projectId}`,
    sql<{ id: string; selectedTakeId: string | null }[]>`SELECT id, selected_take_id FROM studio_scenes WHERE project_id = ${projectId}`,
    sql<{ id: string; imageKey: string | null; status: string }[]>`SELECT id, image_key, status FROM mv_character_photos WHERE project_id = ${projectId}`,
    sql<{ id: string }[]>`SELECT id FROM mv_characters WHERE project_id = ${projectId}`,
    sql<{ id: string }[]>`SELECT id FROM studio_assets WHERE project_id = ${projectId}`,
    sql<{ id: string }[]>`SELECT id FROM mv_clips WHERE project_id = ${projectId}`,
    sql<{ id: string }[]>`SELECT id FROM mv_intake_links WHERE project_id = ${projectId}`,
  ]);
  const now = Date.now();
  const fresh = (modified: Date | null): boolean => !modified || now - modified.getTime() < FRESH_MS;
  const sizeOf = new Map(objects.map((object) => [object.key, object.size]));
  const under = (prefix: string) => objects.filter((object) => object.key.startsWith(prefix));
  const folderItem = (prefix: string, label: string, extra: Partial<Item> = {}): Item | null => {
    const files = under(prefix);
    if (!files.length || files.some((file) => fresh(file.modified))) return null;
    return { key: prefix, bytes: files.reduce((sum, file) => sum + file.size, 0), files: files.length, label, ...extra };
  };
  // A take is in use when anything but the takes themselves names it (a pick, a link, a clip, a snapshot…).
  const mentioned = (takeId: string): boolean => refs.others.includes(takeId);
  // A file is in use when any row (takes included) or snapshot names it.
  const text = `${refs.others}\n${refs.takes}`;

  /* ---------- takes */
  const takeIds = new Set(takes.map((take) => take.id));
  const picked = new Set(scenes.map((scene) => scene.selectedTakeId).filter((id): id is string => Boolean(id)));
  const keep = new Set(picked);
  // A scene with no pick keeps its newest finished video.
  for (const scene of scenes) {
    if (scene.selectedTakeId) continue;
    const newest = takes.filter((take) => take.sceneId === scene.id && take.status === 'READY').sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (newest) keep.add(newest.id);
  }
  // A video a kept edit was made from.
  for (const take of takes) if (keep.has(take.id) && take.editSource) for (const source of takes) if (source.videoKey === take.editSource) keep.add(source.id);
  const categories: Plan['categories'] = { alternates: [], failed: [], resumable: [], photos: [], orphans: [] };
  for (const take of takes) {
    if (keep.has(take.id) || mentioned(take.id)) continue;
    const category: CleanupCategory | null =
      take.status === 'READY' ? 'alternates' : take.status === 'FAILED' && (take.keyframeKey || take.hasOutputs) ? 'resumable' : take.status === 'FAILED' || take.status === 'CANCELED' ? 'failed' : null;
    if (!category) continue; // Running.
    const item = folderItem(`${base}takes/${take.id}/`, category === 'alternates' ? 'Unpicked video' : 'Failed video', { takeId: take.id });
    if (item) categories[category].push(item);
  }

  /* ---------- photo shoots */
  for (const photo of photos) {
    if (photo.status !== 'READY' && photo.status !== 'FAILED') continue;
    const key = photo.imageKey;
    // Its own row names its key and id once; any other mention (a character, a scene, a take, a snapshot) means it is used.
    if (key && occurrences(text, key) > 1) continue;
    // (The key itself carries the id: count the id with the key taken out.)
    if (occurrences(key ? text.split(key).join('') : text, photo.id) > 1) continue;
    const object = key ? objects.find((item) => item.key === key) : undefined;
    if (object && fresh(object.modified)) continue;
    categories.photos.push({ key: key ?? '', bytes: object?.size ?? 0, files: object ? 1 : 0, photoId: photo.id, label: 'Photo-shoot picture' });
  }

  /* ---------- orphans: known layouts only */
  const exists = {
    take: takeIds,
    character: new Set(characters.map((row) => row.id)),
    asset: new Set(assets.map((row) => row.id)),
    clip: new Set(clips.map((row) => row.id)),
    intake: new Set(intake.map((row) => row.id)),
    scene: new Set(scenes.map((row) => row.id)),
  };
  const referenced = (key: string): boolean => {
    if (text.includes(key)) return true;
    // A cache beside a file (song.mp3.vocals.wav, photo.jpg.ref.jpg) lives as long as that file is used.
    const suffix = CACHE_SUFFIXES.find((item) => key.endsWith(item));
    return suffix ? referenced(key.slice(0, -suffix.length)) || sizeOf.has(key.slice(0, -suffix.length)) : false;
  };
  const orphanFolders = new Set<string>();
  for (const object of objects) {
    if (fresh(object.modified)) continue;
    const rest = object.key.slice(base.length);
    let orphan = false;
    let folder: string | null = null;
    let match: RegExpExecArray | null;
    if ((match = new RegExp(`^takes/(${UUID})/`).exec(rest))) {
      if (!exists.take.has(match[1]!)) folder = `${base}takes/${match[1]}/`;
    } else if ((match = new RegExp(`^characters/(${UUID})/`).exec(rest))) {
      if (!exists.character.has(match[1]!)) folder = `${base}characters/${match[1]}/`;
      else orphan = !referenced(object.key);
    } else if ((match = new RegExp(`^intake/(${UUID})/`).exec(rest))) {
      if (!exists.intake.has(match[1]!) && !referenced(object.key)) orphan = true;
    } else if ((match = new RegExp(`^assets/(${UUID})-`).exec(rest))) {
      orphan = !exists.asset.has(match[1]!) && !referenced(object.key);
    } else if ((match = new RegExp(`^clips/(${UUID})\\.`).exec(rest))) {
      orphan = !referenced(object.key);
    } else if ((match = new RegExp(`^references/(${UUID})-`).exec(rest))) {
      orphan = !referenced(object.key);
    } else if (/^(final|versions|handover|characters\/detect|characters\/photos)\//.test(rest)) {
      orphan = !referenced(object.key);
    } else if (/^prologue\/(frames\/|frame-)/.test(rest)) {
      orphan = true; // Engine inputs only (the cold-open module removes them itself too).
    } else if (/^prologue\/(cold-open-[^/]+|clips\/[^/]+|voice\/[^/]+)$/.test(rest)) {
      orphan = !referenced(object.key);
    }
    if (folder) orphanFolders.add(folder);
    else if (orphan) categories.orphans.push({ key: object.key, bytes: object.size, files: 1, label: rest.split('/')[0] ?? 'file' });
  }
  for (const folderKey of orphanFolders) {
    const item = folderItem(folderKey, folderKey.includes('/takes/') ? 'Files of a deleted video' : 'Files of a deleted character');
    if (item) categories.orphans.push(item);
  }
  // A photo-shoot picture handled above is not counted twice.
  const photoKeys = new Set(categories.photos.map((item) => item.key));
  categories.orphans = categories.orphans.filter((item) => !photoKeys.has(item.key));

  return { projectBytes: objects.reduce((sum, object) => sum + object.size, 0), categories };
}

function summary(plan: Plan) {
  return CLEANUP_CATEGORIES.map((id) => {
    const items = plan.categories[id];
    return {
      id,
      ...INFO[id],
      files: items.reduce((sum, item) => sum + item.files, 0),
      bytes: items.reduce((sum, item) => sum + item.bytes, 0),
      count: items.length,
    };
  });
}
export type CleanupSummary = ReturnType<typeof summary>;

async function guard(auth: AuthContext, workspaceId: string, projectId: string): Promise<void> {
  await workspaceAccess(auth, workspaceId, true);
  await projectRow(workspaceId, projectId);
}

/** Dry run: what would go, by category. Nothing changes. */
export async function cleanupPlan(auth: AuthContext, workspaceId: string, projectId: string) {
  await guard(auth, workspaceId, projectId);
  const plan = await buildPlan(projectId, workspaceId);
  return { projectBytes: plan.projectBytes, categories: summary(plan), busy: await busyReasons(projectId) };
}

const cleaning = new Set<string>();

/** Removes the chosen categories (the plan is recomputed here, never taken from the browser). */
export async function runCleanup(auth: AuthContext, workspaceId: string, projectId: string, chosen: CleanupCategory[]) {
  await guard(auth, workspaceId, projectId);
  if (cleaning.has(projectId)) throw AppError.conflict('This project is already being cleaned up.');
  const busy = await busyReasons(projectId);
  if (busy.length) throw AppError.conflict(`Clean up when nothing is running: ${busy.join(', ')}.`);
  const [handing] = await sql`SELECT 1 FROM project_offers WHERE project_id = ${projectId} AND status IN ('ACCEPTED', 'RUNNING')`;
  if (handing) throw AppError.conflict('This project is being copied to someone right now. Clean it up when that is done.');
  cleaning.add(projectId);
  try {
    const before: StorageStatus = await storageStatus(auth);
    const plan = await buildPlan(projectId, workspaceId);
    let files = 0;
    let bytes = 0;
    const done: Partial<Record<CleanupCategory, number>> = {};
    for (const category of CLEANUP_CATEGORIES) {
      if (!chosen.includes(category)) continue;
      for (const item of plan.categories[category]) {
        if (item.takeId) {
          // Like deleting a take by hand: hidden (kept for the token ledger), unpicked, files removed.
          const hidden = await sql`
            UPDATE studio_takes SET status = 'CANCELED' WHERE id = ${item.takeId} AND project_id = ${projectId} AND status IN ('READY', 'FAILED', 'CANCELED')
              AND NOT EXISTS (SELECT 1 FROM studio_scenes s WHERE s.selected_take_id = ${item.takeId})
            RETURNING id`;
          if (!hidden.length) continue; // Picked or restarted since the plan: keep it.
          await deletePrefix(item.key);
        } else if (item.photoId) {
          await sql`DELETE FROM mv_character_photos WHERE id = ${item.photoId} AND project_id = ${projectId}`;
          if (item.key) await deleteObject(item.key);
        } else if (item.key.endsWith('/')) {
          await deletePrefix(item.key);
        } else {
          await deleteObject(item.key);
        }
        files += item.files;
        bytes += item.bytes;
        done[category] = (done[category] ?? 0) + item.files;
      }
    }
    if (files) await sql`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
    const after = await storageStatus(auth);
    logger.info({ projectId, userId: auth.userId, files, bytes, categories: done }, 'project cleaned up');
    return {
      freedBytes: bytes,
      freedFiles: files,
      byCategory: done,
      projectBytesBefore: plan.projectBytes,
      projectBytesAfter: Math.max(0, plan.projectBytes - bytes),
      storageBefore: { usedBytes: before.usedBytes, quotaBytes: before.quotaBytes, percent: before.percent },
      storageAfter: { usedBytes: after.usedBytes, quotaBytes: after.quotaBytes, percent: after.percent },
    };
  } finally {
    cleaning.delete(projectId);
  }
}
