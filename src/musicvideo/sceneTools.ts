/**
 * Storyboard scene tools beyond add / edit / delete:
 *
 *   duplicate   a full copy of a scene (script, cast, look, edits, timing),
 *               placed right after it, or after any scene (paste). With
 *               `withVideo`, its chosen finished take comes too, with its own
 *               copies of the files (never shared keys: deleting one copy
 *               must not break the other).
 *   tweak       a NEW scene made from a generated one: a frame of its video
 *               becomes the new scene's reference photo (same person, place,
 *               light and framing), and the artist's instruction says what
 *               changes ("she smiles, then laughs", "he turns to the camera
 *               and points"). Lip sync can be switched on so the new shot
 *               sings this scene's part of the song. It is shot like any
 *               scene (price shown first).
 *   split       one scene = one shot: the director proposes breaking a script
 *               that holds several moments into one scene per moment (same
 *               cast, wardrobe, place and light, every moment kept), and the
 *               artist applies it or keeps the scene as one shot (shotSplit.ts).
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { copyObject, deleteObject, downloadToFile, keys, listObjects, uploadFile } from '../services/storage.service.js';
import * as studio from '../studio/service.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { getStudioSettings } from '../studio/settings.js';
import { ACTIVE_TAKE, type SceneRow, type TakeRow } from '../studio/types.js';
import { splitScene } from './director.js';
import { access, assertStage, charged, directorContext, load, normalizeOrder, SCENE_STAGES, stopSequence, touch, view } from './service.js';
import { currentProposal, scriptBasis, type SplitPart, type SplitState } from './shotSplit.js';
import { setRows, setsForScene } from './setPick.js';
import { store } from '../accessories/service.js';

/** Columns a copy must not carry over (identity, order, approvals, the chosen take, timestamps). */
const SKIP_SCENE = new Set(['id', 'position', 'selected_take_id', 'approved_at', 'shot_approved_at', 'created_at', 'updated_at']);
const SKIP_TAKE = new Set(['id', 'scene_id', 'created_at', 'updated_at', 'reservation_id']);
const columnCache = new Map<string, string[]>();

async function columns(table: 'studio_scenes' | 'studio_takes', skip: Set<string>): Promise<string[]> {
  const cached = columnCache.get(table);
  if (cached) return cached;
  const rows = await sql<{ name: string }[]>`SELECT column_name AS name FROM information_schema.columns WHERE table_name = ${table} ORDER BY ordinal_position`;
  const list = rows.map((row) => row.name).filter((name) => !skip.has(name));
  columnCache.set(table, list);
  return list;
}

async function sceneOf(projectId: string, sceneId: string) {
  const [scene] = await sql<{ id: string; kind: string; selectedTakeId: string | null; description: string; characterIds: string[] }[]>`
    SELECT id, kind, selected_take_id, description, character_ids FROM studio_scenes WHERE id = ${sceneId} AND project_id = ${projectId}`;
  if (!scene) throw AppError.notFound('Scene');
  return scene;
}

/** Copies the scene row; returns the new id. `overrides` set columns on the copy. */
export async function copySceneRow(sceneId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const list = await columns('studio_scenes', SKIP_SCENE);
  const kept = list.filter((name) => !(name in overrides));
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO studio_scenes (position, ${sql(kept)})
    SELECT 100000, ${sql(kept)} FROM studio_scenes WHERE id = ${sceneId} RETURNING id`;
  const id = row!.id;
  if (Object.keys(overrides).length) await sql`UPDATE studio_scenes SET ${sql(overrides as Record<string, never>)} WHERE id = ${id}`;
  return id;
}

/** Copies a finished take (row + every file under its folder) onto another scene. */
async function copyTake(workspaceId: string, projectId: string, takeId: string, sceneId: string): Promise<string> {
  const list = await columns('studio_takes', SKIP_TAKE);
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO studio_takes (scene_id, ${sql(list)})
    SELECT ${sceneId}, ${sql(list)} FROM studio_takes WHERE id = ${takeId} RETURNING id`;
  const newId = row!.id;
  const from = `${keys.studio(workspaceId, projectId)}/takes/${takeId}/`;
  const to = `${keys.studio(workspaceId, projectId)}/takes/${newId}/`;
  for (const object of await listObjects(from)) await copyObject(object.key, object.key.replace(from, to));
  // Every key that pointed into the old folder now points into the new one.
  await sql`
    UPDATE studio_takes SET
      video_key = replace(video_key, ${from}, ${to}),
      thumb_key = replace(thumb_key, ${from}, ${to}),
      keyframe_key = replace(keyframe_key, ${from}, ${to}),
      spec = replace(spec::text, ${from}, ${to})::jsonb,
      outputs = replace(outputs::text, ${from}, ${to})::jsonb
    WHERE id = ${newId}`;
  return newId;
}

export async function placeAfter(projectId: string, newId: string, afterId: string): Promise<void> {
  const order = (await sql<{ id: string }[]>`SELECT id FROM studio_scenes WHERE project_id = ${projectId} AND id <> ${newId} ORDER BY position`).map((row) => row.id);
  const at = order.indexOf(afterId);
  order.splice(at < 0 ? order.length : at + 1, 0, newId);
  await normalizeOrder(projectId, order);
}

/**
 * A copy of a scene. With `takeId` (one of its finished takes, usually one it did not pick): "use this
 * video for a new scene": the new scene gets its own COPY of that take (row and files), so deleting the
 * original scene or take never touches it, and it plays in the sequence (never an overlay), approved when
 * the source was, editable like any other scene.
 */
export async function duplicateScene(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, options: { withVideo: boolean; afterSceneId?: string | undefined; takeId?: string | undefined }) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const source = await sceneOf(projectId, sceneId);
  const after = options.afterSceneId ? await sceneOf(projectId, options.afterSceneId) : source;
  if (options.takeId) {
    const [take] = await sql<{ status: string }[]>`SELECT status FROM studio_takes WHERE id = ${options.takeId} AND scene_id = ${sceneId}`;
    if (!take) throw AppError.notFound('Take');
    if (take.status !== 'READY') throw AppError.badRequest('Only a finished video can start a new scene.');
    const [row] = await sql<{ approvedAt: Date | null }[]>`SELECT approved_at FROM studio_scenes WHERE id = ${sceneId}`;
    const newId = await copySceneRow(sceneId, { approved_at: row?.approvedAt ?? null });
    const takeId = await copyTake(workspaceId, projectId, options.takeId, newId);
    await sql`UPDATE studio_scenes SET selected_take_id = ${takeId}, edits = jsonb_set(edits, '{overlay}', 'null'::jsonb) WHERE id = ${newId}`;
    await placeAfter(projectId, newId, after.id);
    await touch(projectId);
    return view(auth, workspaceId, projectId);
  }
  const newId = await copySceneRow(sceneId, {});
  if (options.withVideo && source.selectedTakeId) {
    const [take] = await sql<{ status: string }[]>`SELECT status FROM studio_takes WHERE id = ${source.selectedTakeId}`;
    if (take?.status === 'READY') {
      const takeId = await copyTake(workspaceId, projectId, source.selectedTakeId, newId);
      await sql`UPDATE studio_scenes SET selected_take_id = ${takeId} WHERE id = ${newId}`;
    }
  }
  // An OUTRO stays last: pasting "after" it lands just before it.
  await placeAfter(projectId, newId, after.id);
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

export async function tweakScene(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, input: { instruction: string; lipSync: boolean; frameAt?: number | undefined }) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const source = await sceneOf(projectId, sceneId);
  if (!source.selectedTakeId) throw AppError.badRequest('Generate (and pick) a video for this scene first: the new scene starts from a frame of it.');
  const [take] = await sql<{ videoKey: string | null; status: string }[]>`SELECT video_key, status FROM studio_takes WHERE id = ${source.selectedTakeId}`;
  if (take?.status !== 'READY' || !take.videoKey) throw AppError.badRequest('This scene has no finished video yet.');

  const dir = await mkdtemp(join(tmpdir(), 'tweak-'));
  try {
    const video = join(dir, 'take.mp4');
    await downloadToFile(take.videoKey, video);
    const { durationSec } = await probe(video);
    const at = Math.max(0, Math.min(durationSec - 0.05, input.frameAt ?? durationSec / 2));
    const frame = join(dir, 'frame.png');
    await ffmpeg(['-ss', at.toFixed(3), '-i', video, '-frames:v', '1', frame]);
    const [asset] = await sql<{ id: string }[]>`
      INSERT INTO studio_assets (project_id, workspace_id, role, key, name, content_type, size, meta, status)
      VALUES (${projectId}, ${workspaceId}, 'PHOTO', '', ${`frame-of-scene-${at.toFixed(1)}s.png`}, 'image/png', 0, ${json({ subject: true, fromScene: sceneId, frameAt: at })}, 'PENDING') RETURNING id`;
    const key = keys.studioAsset(workspaceId, projectId, asset!.id, `frame-${randomUUID().slice(0, 8)}.png`);
    await uploadFile(key, frame, 'image/png');
    await sql`UPDATE studio_assets SET key = ${key}, status = 'READY' WHERE id = ${asset!.id}`;

    const instruction = input.instruction.trim();
    const newId = await copySceneRow(sceneId, {
      kind: 'STORY',
      description: `${source.description.slice(0, 300)} → ${instruction.slice(0, 300)}`,
      prompt:
        `Continue the exact shot in the reference frame: the same person (identical face, hair, skin, build and wardrobe), the same place, lighting and camera framing. ` +
        `${instruction}. Natural, real movement; keep the camera subtle.`,
      lip_sync: input.lipSync && source.characterIds.length > 0,
    });
    // uuid[] needs an explicit cast (a plain array binds as text[]).
    await sql`UPDATE studio_scenes SET photo_asset_ids = ARRAY[${asset!.id}::uuid] WHERE id = ${newId}`;
    await placeAfter(projectId, newId, sceneId);
    await touch(projectId);
    return view(auth, workspaceId, projectId);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Deletes every generated video of the project, files included, to start the
 * shoot over or free storage. Scenes, scripts, cast, song, mix and settings
 * stay. Running takes are cancelled (their unused tokens go back), "Generate
 * all" is stopped, scene locks are lifted, and a project past the storyboard
 * goes back to it. Optionally the finished master, the quick clips and the
 * cold-open film go too. A master being stitched must be stopped first.
 */
export async function deleteAllVideos(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  options: { master: boolean; clips: boolean; coldOpen: boolean },
) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  if (project.status === 'ASSEMBLING') throw AppError.conflict('The master is being stitched: stop it first, then delete the videos.');
  if (mv.sequence?.active) await stopSequence(auth, workspaceId, projectId, true);

  const scenes = (await sql<{ id: string }[]>`SELECT id FROM studio_scenes WHERE project_id = ${projectId}`).map((row) => row.id);
  await studio.cancelScenes(projectId, scenes);
  const finished = await studio.finishedTakeIds(projectId);
  await sql`UPDATE studio_scenes SET selected_take_id = NULL, shot_approved_at = NULL, updated_at = now() WHERE project_id = ${projectId}`;
  // Cancelled takes still clean up after themselves in their workers; the rest go now (rows and files).
  if (finished.length) await sql`DELETE FROM studio_takes WHERE id = ANY(${finished}::uuid[])`;
  await studio.dropTakeFiles(workspaceId, projectId, finished);

  let masters = 0;
  if (options.master && (project.outputKey || project.thumbKey)) {
    for (const key of [project.outputKey, project.thumbKey]) if (key) await deleteObject(key).catch(() => undefined);
    await sql`UPDATE studio_projects SET output_key = NULL, thumb_key = NULL, status = 'DRAFT', progress = 0, updated_at = now() WHERE id = ${projectId}`;
    masters = 1;
  }
  let clips = 0;
  if (options.clips) {
    const rows = await sql<{ id: string; outputKey: string | null; thumbKey: string | null; status: string }[]>`
      SELECT id, output_key, thumb_key, status FROM mv_clips WHERE project_id = ${projectId}`;
    for (const clip of rows.filter((row) => row.status !== 'RENDERING' && row.status !== 'QUEUED')) {
      for (const key of [clip.outputKey, clip.thumbKey]) if (key) await deleteObject(key).catch(() => undefined);
      await sql`DELETE FROM mv_clips WHERE id = ${clip.id}`;
      clips += 1;
    }
  }
  let coldOpen = false;
  if (options.coldOpen) {
    const [prologue] = await sql<{ outputKey: string | null; thumbKey: string | null; status: string }[]>`
      SELECT output_key, thumb_key, status FROM mv_prologues WHERE project_id = ${projectId}`;
    if (prologue && prologue.status !== 'FILMING' && (prologue.outputKey || prologue.thumbKey)) {
      for (const key of [prologue.outputKey, prologue.thumbKey]) if (key) await deleteObject(key).catch(() => undefined);
      // The plan (shots, voice-over) stays: it can be filmed again.
      await sql`UPDATE mv_prologues SET output_key = NULL, thumb_key = NULL, duration_sec = NULL, status = 'DRAFT', progress = 0, step = '', updated_at = now() WHERE project_id = ${projectId}`;
      coldOpen = true;
    }
  }

  // Past the storyboard there is nothing left to shoot or master from: back to the storyboard.
  if (mv.stage === 'SHOOT' || mv.stage === 'MASTER') {
    const approvals = Object.fromEntries(Object.entries(mv.approvals).filter(([stage]) => !['STORYBOARD', 'SHOOT', 'MASTER'].includes(stage)));
    await sql`UPDATE mv_projects SET stage = 'STORYBOARD', approvals = ${json(approvals)}, auto_mode = false, updated_at = now() WHERE project_id = ${projectId}`;
  }
  await touch(projectId);
  return { project: await view(auth, workspaceId, projectId), deleted: { takes: finished.length, masters, clips, coldOpen } };
}

/* ------------------------------------------------------------------ one scene → several shots */

async function splitSceneRow(projectId: string, sceneId: string): Promise<SceneRow> {
  const [scene] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId} AND project_id = ${projectId}`;
  if (!scene) throw AppError.notFound('Scene');
  return scene;
}

/** The director reads the script and proposes one scene per shot (or says it fits one). Charged like a scene plan. */
export async function proposeSplit(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const scene = await splitSceneRow(projectId, sceneId);
  const script = (scene.prompt ?? '').trim() || scene.description.trim();
  if (script.length < 10) throw AppError.badRequest('This scene has no script yet: plan it first, then ask for a split.');
  const context = await directorContext(project, mv);
  const { costs } = await getStudioSettings();
  // The venue and props on the scene: every part keeps the same background, set and props.
  const picks = setsForScene(scene, await setRows(projectId).catch(() => []), await store(project.createdById));
  const set = [picks.venue ? `${picks.venue.name}: ${picks.venue.description}` : '', picks.props.length ? `props: ${picks.props.map((prop) => `${prop.name} (${prop.description})`).join('; ')}` : ''].filter(Boolean).join('; ');
  const result = await charged(auth, workspaceId, projectId, 'MV_SCENE', costs.mvScene, `Music video · ${project.title.slice(0, 50)}: scene ${scene.position + 1} split`, () =>
    splitScene(context, {
      kind: scene.kind,
      description: scene.description,
      prompt: script,
      durationSec: scene.durationSec,
      characterIds: scene.characterIds ?? [],
      costume: scene.costume ?? null,
      location: scene.location ?? null,
      timeOfDay: scene.timeOfDay ?? null,
      lyric: scene.lyric ?? null,
      mode: scene.mode ?? null,
      lipSync: scene.lipSync,
      set: set || null,
    }),
  );
  const parts: SplitPart[] = result.parts.map((part) => ({
    title: part.title.slice(0, 80),
    subtitle: part.subtitle.slice(0, 120),
    description: part.description.slice(0, 1000),
    prompt: part.prompt.slice(0, 2000),
    shot: part.shot,
    transition: part.transition,
    durationSec: part.durationSec,
    lyric: part.lyric.slice(0, 300),
    mode: part.lipSync ? 'PERFORMANCE' : part.mode === 'PERFORMANCE' ? (part.characterIds.length ? 'NARRATIVE' : 'BROLL') : part.mode,
    lipSync: part.lipSync,
    emotion: part.lipSync ? part.emotion : null,
    intensity: Math.min(3, Math.max(1, Math.round(part.intensity))),
    characterIds: part.characterIds,
    shows: part.shows.map((beat) => beat.slice(0, 120)),
  }));
  const state: SplitState = {
    ...(scene.split ?? {}),
    // A director who looked and found one shot enough: the free advice stops for this script.
    ...(result.verdict === 'ONE_SHOT' ? { kept: scriptBasis(scene) } : {}),
    proposal: { basis: scriptBasis(scene), at: new Date().toISOString(), verdict: result.verdict, beats: result.beats.slice(0, 12).map((beat) => beat.slice(0, 120)), why: result.why.slice(0, 1200), parts },
  };
  await sql`UPDATE studio_scenes SET split = ${json(state)} WHERE id = ${sceneId}`;
  return view(auth, workspaceId, projectId);
}

/**
 * Applies the director's split: the scene becomes the first part (its id, takes, photos and
 * settings stay with it) and the other parts are inserted right after it as copies of the scene
 * (same cast, wardrobe, place, time of day, venue photos, lyric settings), each with its own
 * script, shot, length and lyric. Approval carries over: the artist approved the moment and
 * agreed to the split.
 */
export async function applySplit(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const scene = await splitSceneRow(projectId, sceneId);
  const proposal = currentProposal(scene);
  if (!proposal || proposal.verdict !== 'SPLIT' || proposal.parts.length < 2) throw AppError.badRequest('Ask the director for the split first (or the script changed since: ask again).');
  const [busy] = await sql<{ id: string }[]>`SELECT id FROM studio_takes WHERE scene_id = ${sceneId} AND status IN ${sql(ACTIVE_TAKE as TakeRow['status'][])} LIMIT 1`;
  if (busy) throw AppError.badRequest('This scene is being filmed: stop it or let it finish, then split it.');
  const { limits } = await getStudioSettings();
  const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM studio_scenes WHERE project_id = ${projectId}`;
  const room = limits.maxScenes - count + 1;
  if (proposal.parts.length > room) throw AppError.badRequest(`A project holds up to ${limits.maxScenes} scenes: delete ${proposal.parts.length - room} first, or keep this one as one shot.`);

  await replaceWithParts(projectId, scene, proposal.parts);
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

/** One part of a split scene: its own script, shot, length and lyric. */
export interface ScenePart {
  title: string;
  subtitle: string;
  description: string;
  prompt: string;
  shot: string;
  transition: string;
  durationSec: number;
  lyric: string;
  mode: string | null;
  lipSync: boolean;
  emotion?: string | null | undefined;
  intensity?: number | null | undefined;
  characterIds: string[];
}

/**
 * The scene becomes its first part (same id, takes, photos and settings) and the others are inserted right
 * after it as copies of it: wardrobe, place, time of day, venue, venue photos, lyric settings and approval
 * all carry over. `states`: what the script loop said about each part.
 */
export async function replaceWithParts(projectId: string, scene: SceneRow, parts: readonly ScenePart[], states: readonly (SplitState | null)[] = []): Promise<string[]> {
  const columnsOf = (part: ScenePart) => ({
    title: part.title,
    subtitle: part.subtitle,
    description: part.description,
    prompt: part.prompt,
    shot: part.shot,
    transition: part.transition,
    duration_sec: part.durationSec,
    lyric: part.lyric || null,
    mode: part.mode,
    lip_sync: part.lipSync,
    features_subject: part.characterIds.length > 0,
    emotion: part.emotion ?? null,
    intensity: part.intensity ?? null,
    transition_mode: 'AI',
  });
  const last = parts.length - 1;
  // Intro stays on the first part, outro on the last; the parts between are story.
  const kindOf = (index: number): SceneRow['kind'] => (scene.kind === 'INTRO' && index === 0 ? 'INTRO' : scene.kind === 'OUTRO' && index === last ? 'OUTRO' : 'STORY');
  const [first, ...rest] = parts;
  const ids = [scene.id];
  for (const [offset, part] of rest.entries()) {
    const id = await copySceneRow(scene.id, { ...columnsOf(part), kind: kindOf(offset + 1), reference: null, approved_at: scene.approvedAt });
    const state = states[offset + 1];
    // (edits is NOT NULL: a fresh part has none, '{}'. Setting it to null made every split fail.)
    await sql`UPDATE studio_scenes SET character_ids = ${part.characterIds}::uuid[], edits = '{}'::jsonb, split = ${state ? json(state) : null} WHERE id = ${id}`;
    await placeAfter(projectId, id, ids.at(-1)!);
    ids.push(id);
  }
  const state = states[0];
  await sql`UPDATE studio_scenes SET ${sql({ ...columnsOf(first!), kind: kindOf(0) } as unknown as Record<string, never>)}, character_ids = ${first!.characterIds}::uuid[], split = ${state ? json(state) : null}, updated_at = now() WHERE id = ${scene.id}`;
  return ids;
}

/** The artist keeps the scene as one shot: no more split advice for this script. Free. */
export async function keepOneShot(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string) {
  await access(auth, workspaceId, true);
  const scene = await splitSceneRow(projectId, sceneId);
  await sql`UPDATE studio_scenes SET split = ${json({ ...(scene.split ?? {}), proposal: null, kept: scriptBasis(scene) })} WHERE id = ${sceneId}`;
  return view(auth, workspaceId, projectId);
}
