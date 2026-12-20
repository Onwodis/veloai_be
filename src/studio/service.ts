/**
 * AI video studio: projects, uploads, identity, shot list, takes, assembly.
 *
 * Flow:
 *   1. create a project (AI video from a script, or music video)
 *   2. upload photos (of the creator, and optional scene photos) + music
 *   3. identity: Claude reads the creator's photos → face/body-frame profile
 *   4. shot list: written by the creator and/or planned by the director
 *   5. generate N takes per scene (token-gated), review, pick one per scene
 *   6. assemble: enhance, join with transitions, grade, master (token-gated)
 */
import { reshootInstruction, type ReshootMove } from './reshoot.js';
import { getBinDays } from '../projects/binSettings.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { completeMultipart, copyObject, deleteObject, deletePrefix, headObject, keys, PART_SIZE, presignPut, readUrl, startMultipart } from '../services/storage.service.js';
import { withMoves } from '../moves/prompt.js';
import { lightState, wantLightTakes } from './lightTakes.js';
import { referenceView, withReference } from './sceneReference.js';
import { releaseSystem, reserveTokens, settleSystem } from '../services/token.service.js';
import { requireMembership } from '../services/workspace.service.js';
import { meContext, mentionsMe, replaceMe } from '../likeness/service.js';
import { trackUpload } from '../storage/ledger.js';
import { assertStorage, SIZE_ESTIMATE } from '../storage/service.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { ENGINE_NAME, hideEngine } from '../utils/engineName.js';
import { sceneStarts } from './assemble.js';
import { ASPECTS, clampText, grooveKind, lipSafeShot, LOOKS, SHOTS } from './cinema.js';
import { overlayOf, parseEdits, type ClipEdits } from './clipEdits.js';
import { wrongShape } from './pictureShape.js';
import { analyzeIdentity as runIdentity, planScenes } from './director.js';
import * as fal from './fal.js';
import { assemblyRunning, enqueueAssembly, enqueueTake, pauseInterruptedAssembly } from './queue.js';
import type { CreateAssetInput, CreateStudioInput, SceneInput, UpdateStudioInput } from './schemas.js';
import { getStudioSettings } from './settings.js';
import { getVideoModelSettings, withModelPicks } from './videoModels.js';
import { familyOf, lessonsForShot } from './lessons.js';
import { json, sql, type Tx } from './sql.js';
import { settleBatch, takeCost } from './takes.js';
import { fillImpliedCast, sceneCasts, WARDROBE_CHANGE, type SceneCast } from '../musicvideo/cast.js';
import { artistAbsent } from '../musicvideo/impliedCast.js';
import { setRows, setsForScene, withoutAt, type PickedProp, type SetRow } from '../musicvideo/setPick.js';
import { store } from '../accessories/service.js';
import { dressed } from '../accessories/use.js';
import { FRAME_REFUSED } from './frameCheck.js';
import { currentCheck, currentProposal, readyToFilm, splitAdvice } from '../musicvideo/shotSplit.js';
import { reading, thinking } from '../musicvideo/scriptReading.js';
import { momentOf, settingWords, staleIdeas, venueWords } from '../musicvideo/ideasPlan.js';
import { ANALYSIS_VERSION } from '../musicvideo/analysis.js';
import { parseDirection, placeText, songContext } from '../musicvideo/songmap.js';
import { cutToRange, syncPlan } from '../musicvideo/sync.js';
import { queueLightCopy, removeLightCopy } from '../musicvideo/lightSong.js';
import { ACTIVE_TAKE, DEFAULT_FINISH, type AssetRow, type Finish, type Identity, type ProjectRow, type SceneRow, type TakeRow, type TakeSpec } from './types.js';
import { checkContent, contentAdvice, isContentFlag } from './contentCheck.js';
import { exportTitle } from '../utils/exportTitle.js';
import { parseLook, parsePlace } from '../musicvideo/lyricStyles.js';
import { feelAt, type SongFeel } from '../musicvideo/songFeel.js';

/* ------------------------------------------------------------------ music rhythm for prompts */

interface StoredAnalysis {
  bpm: number | null;
  energy: number[];
  sections: { start: number; end: number; label: string }[];
  /** Tracked beats and bar starts, seconds into the song (analysis v2). */
  beats?: number[];
  downbeats?: number[];
  /** The song's feel (analysis v5, songFeel.ts). */
  feel?: SongFeel | null;
}

async function songAnalysis(projectId: string, assetId: string): Promise<StoredAnalysis | null> {
  const [row] = await sql<{ audioAnalysis: Record<string, StoredAnalysis & { version?: number }> | null }[]>`SELECT audio_analysis FROM mv_projects WHERE project_id = ${projectId}`.catch(() => []);
  const stored = row?.audioAnalysis?.[assetId] ?? null;
  if (stored && (stored.version ?? 1) >= ANALYSIS_VERSION) return stored;
  // Outdated (before v4 every energy value was null and the song one section): measure it again.
  const context = await songContext(projectId).catch(() => null);
  return context?.analysis ?? stored;
}

/** Tempo, section and energy of the song under a shot (energy curve is 0.5 s windows). */
function rhythmAt(analysis: StoredAnalysis | null, start: number, duration: number): TakeSpec['rhythm'] {
  if (!analysis) return undefined;
  const from = Math.max(0, Math.floor(start / 0.5));
  const to = Math.min(analysis.energy.length, Math.ceil((start + duration) / 0.5));
  // Only measured values (a stored null is "unknown", not silence).
  const window = analysis.energy.slice(from, Math.max(from + 1, to)).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const energy = window.length ? window.reduce((sum, value) => sum + value, 0) / window.length : 0.5;
  const section = analysis.sections.find((item) => start + duration / 2 >= item.start && start + duration / 2 < item.end)?.label ?? 'Verse';
  // The beats and bar starts under the shot, as seconds from its first frame: what dancers, players
  // and the camera hit (prompts), and what beat alignment lines the clip's movement up with.
  const within = (times: number[] | undefined): number[] =>
    (times ?? []).filter((time) => time >= start - 0.02 && time < start + duration).map((time) => +Math.max(0, time - start).toFixed(2)).slice(0, 32);
  const hits = within(analysis.beats);
  const bars = within(analysis.downbeats);
  // The emotion, danceability and any build / drop / breakdown / peak under the shot (songFeel.ts).
  const feel = feelAt(analysis.feel, start, duration);
  return { bpm: analysis.bpm, section, energy: +energy.toFixed(2), ...(hits.length ? { hits } : {}), ...(bars.length ? { bars } : {}), ...(feel ? { feel } : {}) };
}

/* ------------------------------------------------------------------ access */

async function access(auth: AuthContext, workspaceId: string, write: boolean): Promise<void> {
  if (auth.role === 'SUPER_ADMIN') return;
  await requireMembership(auth.userId, workspaceId, write ? ['OWNER', 'EDITOR'] : undefined);
}

async function loadProject(workspaceId: string, projectId: string): Promise<ProjectRow> {
  const [row] = await sql<ProjectRow[]>`SELECT * FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!row) throw AppError.notFound('Project');
  return row;
}

const assertEditable = (project: ProjectRow): void => {
  if (project.status === 'ASSEMBLING') throw AppError.conflict('The film is being assembled. Wait for it to finish (or cancel it) before editing.');
};

/* ------------------------------------------------------------------ views */

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/** Words that say nothing about which place it is ("the", "at", "night"…), ignored when matching places. */
const VENUE_FILLER = new Set(['the', 'and', 'with', 'for', 'from', 'inside', 'outside', 'near', 'room', 'area', 'scene', 'same', 'night', 'day', 'evening', 'morning', 'interior', 'exterior']);

/**
 * What the project view needs from a take: no full generation spec and no stored
 * engine outputs (tens of KB per take, sent on every load and every poll).
 */
type TakeListRow = Pick<TakeRow, 'id' | 'sceneId' | 'status' | 'keyframeKey' | 'videoKey' | 'thumbKey' | 'durationSec' | 'cost' | 'error' | 'engine' | 'review' | 'createdAt' | 'finishedAt'> & {
  edit: TakeSpec['edit'] | null;
  /** A text card's background (musicvideo/textCard.ts). */
  card: Record<string, unknown> | null;
  hasOutputs: boolean;
  /** A failed take's script (prompt, description, identity), for the content advice. */
  failedText: string | null;
  /** Its light playback copy (studio/lightTakes.ts). */
  lightKey: string | null;
  /** The scene script the take was filmed from (music videos), to spot videos of an older script. */
  specDescription: string | null;
  musicVideo: boolean;
  /** Lip-synced takes: the song second (on the mix) their mouth was synced from. */
  musicStart: number | null;
  isFix: boolean | null;
};

const takeListQuery = (projectId: string) => sql<TakeListRow[]>`
  SELECT id, scene_id, status, keyframe_key, video_key, thumb_key, duration_sec, cost, error, engine, review, created_at, finished_at,
    spec->'edit' AS edit, spec->'card' AS card, (outputs IS NOT NULL AND outputs <> '{}'::jsonb) AS has_outputs,
    to_jsonb(studio_takes)->>'light_key' AS light_key,
    CASE WHEN status = 'FAILED' THEN concat_ws(E'
', spec->>'prompt', spec->>'description', spec->>'identityProfile') END AS failed_text,
    spec ? 'fixOf' AS is_fix, spec->>'description' AS spec_description, COALESCE((spec->>'musicVideo')::boolean, false) AS music_video,
    CASE WHEN COALESCE((spec->>'lipSync')::boolean, false) THEN (spec->'music'->>'start')::float8 END AS music_start
  FROM studio_takes WHERE project_id = ${projectId} AND status <> 'CANCELED' ORDER BY created_at`;

async function takeView(take: TakeListRow, scene?: { description: string }) {
  const light = take.status === 'READY' ? lightState(take.videoKey, take.lightKey) : { key: null, pending: false };
  return {
    id: take.id,
    status: take.status,
    /**
     * Filmed from an older script of its scene (the script was rewritten or edited since): the
     * storyboard shows it as "the wrong video for this scene" with a one-click regenerate.
     */
    outdated: Boolean(scene && take.musicVideo && take.status === 'READY' && !take.edit && !take.card && take.specDescription !== null && take.specDescription.trim() !== scene.description.trim()),
    /** A failed take with paid fal.ai results (or a saved first frame) can resume without paying again. */
    resumable: take.status === 'FAILED' && (take.hasOutputs || Boolean(take.keyframeKey)),
    /** Filmed by "Fix this issue": two of these still flagged and the storyboard stops pushing another paid one. */
    isFix: Boolean(take.isFix),
    edit: take.edit ? { kind: take.edit.kind, sourceTakeId: take.edit.sourceTakeId } : null,
    card: take.card ?? null,
    durationSec: take.durationSec,
    /**
     * Lip-synced takes: the second of the mix (counted from the very start of the song file) the mouth was
     * synced from. The editors keep the footage on its words: in sync when trim-in + this = the
     * scene's place in the song.
     */
    songAt: take.musicStart !== null && take.musicStart !== undefined ? Number(take.musicStart) : null,
    cost: take.cost,
    error: isContentFlag(take.error) ? 'The film engine refused this scene: its content checker flagged it.' : hideEngine(take.error),
    // Refused for its content: what most likely triggered it and what to change (free, no AI call).
    contentAdvice: take.status === 'FAILED' && isContentFlag(take.error) ? contentAdvice(take.failedText) : null,
    engine: hideEngine(take.engine),
    // VeloBot's review (music videos): flags + proposed fixes for the storyboard.
    review: take.review
      ? {
          ...take.review,
          summary: hideEngine(take.review.summary),
          issues: take.review.issues?.map((issue) => ({ ...issue, detail: hideEngine(issue.detail) })),
        }
      : null,
    createdAt: take.createdAt.toISOString(),
    finishedAt: iso(take.finishedAt),
    videoUrl: take.videoKey ? await readUrl(take.videoKey) : null,
    /** The 720p copy the storyboard plays (exports use the take itself); `lightPending`: being made. */
    lightUrl: light.key ? await readUrl(light.key) : null,
    lightPending: light.pending,
    thumbUrl: take.thumbKey ? await readUrl(take.thumbKey) : null,
    keyframeUrl: take.keyframeKey ? await readUrl(take.keyframeKey) : null,
  };
}

async function assetView(asset: AssetRow) {
  return {
    id: asset.id,
    role: asset.role,
    name: asset.name,
    contentType: asset.contentType,
    size: Number(asset.size),
    meta: asset.meta,
    status: asset.status,
    url: asset.status === 'READY' ? await readUrl(asset.key) : null,
    createdAt: asset.createdAt.toISOString(),
  };
}

function summary(project: ProjectRow) {
  return {
    id: project.id,
    kind: project.kind,
    title: project.title,
    status: project.status,
    aspect: project.aspect,
    progress: project.progress,
    stage: project.stage,
    tokensCharged: project.tokensCharged,
    /** A stop was asked for and the engine is winding down (a few seconds). */
    cancelRequested: project.cancelRequested,
    error: hideEngine(project.error),
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
    finishedAt: iso(project.finishedAt),
  };
}

/**
 * The project as the app shows it. Pass `assets` when the caller already loaded them
 * (the music-video view does) so they are not fetched twice.
 */
export async function projectView(project: ProjectRow, preloaded: { assets?: AssetRow[] } = {}) {
  return fullView(project, preloaded);
}

async function fullView(project: ProjectRow, preloaded: { assets?: AssetRow[] } = {}) {
  const [assetRows, scenes, takes, settings] = await Promise.all([
    preloaded.assets ? Promise.resolve(preloaded.assets) : sql<AssetRow[]>`SELECT * FROM studio_assets WHERE project_id = ${project.id} ORDER BY created_at`,
    sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${project.id} ORDER BY position`,
    takeListQuery(project.id),
    getStudioSettings(),
  ]);
  const assets = [...assetRows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const starts = sceneStarts(scenes);
  // Picked takes without a light playback copy get one in the background (asked once per set of takes).
  const playing = new Set(scenes.map((scene) => scene.selectedTakeId));
  const unpicked = new Set(scenes.filter((scene) => !scene.selectedTakeId).map((scene) => scene.id));
  wantLightTakes(project.id, takes.filter((take) => take.status === 'READY' && (playing.has(take.id) || unpicked.has(take.sceneId)) && lightState(take.videoKey, take.lightKey).pending).map((take) => take.id));
  return {
    ...summary(project),
    brief: project.brief,
    finish: { ...DEFAULT_FINISH, ...project.finish },
    identity: project.identity ? { ...project.identity, engine: hideEngine(project.identity.engine) } : null,
    consentAt: iso(project.consentAt),
    musicAssetId: project.musicAssetId,
    assets: await Promise.all(assets.map(assetView)),
    scenes: await Promise.all(
      scenes.map(async (scene, index) => ({
        id: scene.id,
        position: scene.position,
        description: scene.description,
        prompt: scene.prompt,
        shot: scene.shot,
        transition: scene.transition,
        durationSec: scene.durationSec,
        featuresSubject: scene.featuresSubject,
        lipSync: scene.lipSync,
        photoAssetIds: scene.photoAssetIds,
        selectedTakeId: scene.selectedTakeId,
        kind: scene.kind ?? 'STORY',
        title: scene.title ?? '',
        subtitle: scene.subtitle ?? '',
        characterIds: scene.characterIds ?? [],
        costume: scene.costume ?? null,
        venueId: scene.venueId ?? null,
        location: scene.location ?? null,
        timeOfDay: scene.timeOfDay ?? null,
        // Recommended venues, looks and costumes, what was picked for this scene only, and the scenes that run on with it.
        setting: scene.setting ?? null,
        ideas: scene.ideas || thinking.has(scene.id) ? { thinking: thinking.has(scene.id), stale: scene.ideas ? staleIdeas(scene.ideas, scene) : false, venues: scene.ideas?.venues ?? [], looks: scene.ideas?.looks ?? [], costumes: scene.ideas?.costumes ?? [] } : null,
        moment: project.kind === 'MUSIC_VIDEO' ? momentOf(scenes, index).map((item) => item.id) : [],
        lyric: scene.lyric ?? null,
        transitionMode: scene.transitionMode ?? 'AI',
        subtitles: scene.subtitles ?? true,
        lyricStyle: scene.lyricStyle ?? null,
        lyricLook: parseLook(scene.lyricLook),
        lyricPlace: parsePlace(scene.lyricPlace),
        // One scene = one shot: the free advice and the director's split, while they fit the script.
        split: { advice: splitAdvice(scene), proposal: currentProposal(scene), check: scriptCheckView(scene) },
        edits: parseEdits(scene.edits),
        mode: scene.mode ?? null,
        emotion: scene.emotion ?? null,
        intensity: scene.intensity ?? null,
        voiceAssetId: scene.voiceAssetId ?? null,
        moves: scene.moves ?? [],
        reference: scene.reference ? await referenceView(scene.reference, assets.find((asset) => asset.id === scene.reference!.assetId)?.key) : null,
        approvedAt: iso(scene.approvedAt ?? null),
        shotApprovedAt: iso(scene.shotApprovedAt ?? null),
        startsAt: starts[index] ?? 0,
        // Words the engines' content filters often refuse, flagged before a take is paid for.
        contentRisks: checkContent(scene.prompt, scene.description, scene.costume),
        takes: await Promise.all(takes.filter((take) => take.sceneId === scene.id).map((take) => takeView(take, scene))),
      })),
    ),
    output: project.outputKey
      ? {
          videoUrl: await readUrl(project.outputKey),
          downloadUrl: await readUrl(project.outputKey, `${project.outputDetails?.fileName?.trim() || exportTitle(project.title)}.mp4`),
          thumbUrl: project.thumbKey ? await readUrl(project.thumbKey) : null,
          durationSec: project.outputDuration,
          sizeBytes: project.outputSize ? Number(project.outputSize) : null,
        }
      : null,
    // Users see "the film engine", never the providers / models (utils/engineName.ts).
    engineLog: project.engineLog.slice(-60).map((entry) => ({ ...entry, engine: hideEngine(entry.engine), ...(entry.detail ? { detail: hideEngine(entry.detail) } : {}) })),
    rates: {
      ...settings.costs,
      imageToVideoDurations: settings.models.imageToVideo.durations,
      textToVideoDurations: settings.models.textToVideo.durations,
      maxTakesPerRequest: settings.limits.maxTakesPerRequest,
      maxScenes: settings.limits.maxScenes,
      maxPhotos: settings.limits.maxPhotos,
      generationAvailable: fal.falConfigured(),
    },
  };
}
export type StudioProjectView = Awaited<ReturnType<typeof fullView>>;

/* ------------------------------------------------------------------ projects */

export async function listProjects(auth: AuthContext, workspaceId: string, page: number, pageSize: number) {
  await access(auth, workspaceId, false);
  const [rows, [count]] = await Promise.all([
    sql<(ProjectRow & { scenes: number; thumbKeyAny: string | null })[]>`
      SELECT p.*, (SELECT count(*)::int FROM studio_scenes s WHERE s.project_id = p.id) AS scenes,
        COALESCE(p.thumb_key, (SELECT t.thumb_key FROM studio_takes t WHERE t.project_id = p.id AND t.status = 'READY' ORDER BY t.created_at DESC LIMIT 1)) AS thumb_key_any
      FROM studio_projects p WHERE p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL AND p.kind <> 'COMMERCIAL'
      ORDER BY p.updated_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    // Commercials live on their company's page, not in the studio list.
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM studio_projects WHERE workspace_id = ${workspaceId} AND deleted_at IS NULL AND kind <> 'COMMERCIAL'`,
  ]);
  return {
    items: await Promise.all(rows.map(async (row) => ({ ...summary(row), scenes: row.scenes, thumbUrl: row.thumbKeyAny ? await readUrl(row.thumbKeyAny) : null, hasOutput: Boolean(row.outputKey) }))),
    page,
    pageSize,
    total: count?.total ?? 0,
    totalPages: Math.max(1, Math.ceil((count?.total ?? 0) / pageSize)),
  };
}

export async function createProject(auth: AuthContext, workspaceId: string, input: CreateStudioInput) {
  await access(auth, workspaceId, true);
  const [row] = await sql<ProjectRow[]>`
    INSERT INTO studio_projects (workspace_id, created_by_id, kind, title, aspect, brief, finish, category)
    VALUES (${workspaceId}, ${auth.userId}, ${input.kind}, ${input.title}, ${input.aspect}, ${json(input.brief)}, ${json(DEFAULT_FINISH)}, ${input.category})
    RETURNING *`;
  return fullView(row!);
}

export async function getProject(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, false);
  return fullView(await loadProject(workspaceId, projectId));
}

export async function updateProject(auth: AuthContext, workspaceId: string, projectId: string, input: UpdateStudioInput) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  const brief = input.brief ? { ...project.brief, ...input.brief } : project.brief;
  const finish = input.finish ? { ...DEFAULT_FINISH, ...project.finish, ...input.finish } : project.finish;
  const [row] = await sql<ProjectRow[]>`
    UPDATE studio_projects SET title = ${input.title ?? project.title}, aspect = ${input.aspect ?? project.aspect},
      brief = ${json(brief)}, finish = ${json(finish)}, updated_at = now()
    WHERE id = ${projectId} RETURNING *`;
  return fullView(row!);
}

/**
 * Delete = move to the bin (soft delete): running work stops, the project
 * disappears for its owners, and files are kept so a super admin can restore
 * it. The daily purge removes binned projects (rows + files) after the bin
 * period (projects/binSettings.ts: two months unless the super admin changes it).
 */
export async function deleteProject(auth: AuthContext, workspaceId: string, projectId: string): Promise<void> {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  await cancelActive(projectId);
  if (project.assemblyReservationId) await releaseSystem(project.assemblyReservationId, workspaceId).catch(() => undefined);
  await sql`
    UPDATE studio_projects SET deleted_at = now(), deleted_by_id = ${auth.userId}, status = CASE WHEN status = 'ASSEMBLING' THEN 'DRAFT' ELSE status END,
      assembly_reservation_id = NULL, cancel_requested = true
    WHERE id = ${projectId}`;
  logger.info({ projectId, by: auth.userId }, 'studio project moved to the bin');
}

/** Removes a project for good: rows (cascade) and every stored file. */
export async function purgeProject(projectId: string): Promise<void> {
  const [project] = await sql<ProjectRow[]>`SELECT * FROM studio_projects WHERE id = ${projectId}`;
  if (!project) return;
  await sql`DELETE FROM studio_projects WHERE id = ${projectId}`;
  await deletePrefix(`${keys.studio(project.workspaceId, projectId)}/`).catch((error: unknown) => logger.warn({ err: error, projectId }, 'studio file cleanup failed'));
}

/** Scheduled: purges projects that have been in the bin for the bin period. */
export async function purgeExpiredBin(): Promise<number> {
  const days = await getBinDays();
  const rows = await sql<{ id: string }[]>`SELECT id FROM studio_projects WHERE deleted_at < now() - make_interval(days => ${days})`;
  for (const row of rows) await purgeProject(row.id);
  return rows.length;
}

/** Super admin: everything in the bin, with the owner and who deleted it. */
export async function listBin() {
  const days = await getBinDays();
  const rows = await sql<
    { id: string; title: string; kind: string; workspaceId: string; workspaceName: string | null; deletedAt: Date; ownerEmail: string | null; ownerName: string | null; deletedByEmail: string | null; createdAt: Date }[]
  >`
    SELECT p.id, p.title, p.kind, p.workspace_id, w.name AS workspace_name, p.deleted_at, p.created_at,
      owner.email AS owner_email, owner.display_name AS owner_name, deleter.email AS deleted_by_email
    FROM studio_projects p
    LEFT JOIN workspaces w ON w.id = p.workspace_id
    LEFT JOIN users owner ON owner.id = p.created_by_id
    LEFT JOIN users deleter ON deleter.id = p.deleted_by_id
    WHERE p.deleted_at IS NOT NULL ORDER BY p.deleted_at DESC LIMIT 500`;
  return rows.map((row) => ({
    ...row,
    deletedAt: row.deletedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    purgeAt: new Date(row.deletedAt.getTime() + days * 86_400_000).toISOString(),
  }));
}

export async function restoreProject(projectId: string): Promise<void> {
  const updated = await sql`UPDATE studio_projects SET deleted_at = NULL, deleted_by_id = NULL, cancel_requested = false, updated_at = now() WHERE id = ${projectId} AND deleted_at IS NOT NULL RETURNING id`;
  if (updated.length === 0) throw AppError.notFound('Deleted project');
}

/** Stops queued/running takes (fal requests are cancelled by their workers on the next poll). */
async function cancelActive(projectId: string): Promise<number> {
  const rows = await sql`UPDATE studio_takes SET status = 'CANCELED', finished_at = now() WHERE project_id = ${projectId} AND status IN ${sql(ACTIVE_TAKE as TakeRow['status'][])} RETURNING id`;
  return rows.length;
}

/**
 * Stops the queued/running takes of some scenes (a "Stop" on a scene). fal.ai
 * requests are cancelled by their workers on the next poll; the worker removes
 * whatever it had already stored. Returns the canceled take ids.
 */
export async function cancelScenes(projectId: string, sceneIds: string[]): Promise<string[]> {
  if (sceneIds.length === 0) return [];
  const rows = await sql<{ id: string; reservationId: string | null; workspaceId: string }[]>`
    UPDATE studio_takes SET status = 'CANCELED', finished_at = now()
    WHERE project_id = ${projectId} AND scene_id = ANY(${sceneIds}::uuid[]) AND status IN ${sql(ACTIVE_TAKE as TakeRow['status'][])}
    RETURNING id, reservation_id, workspace_id`;
  // Batches whose takes were all queued (never picked up) are settled here: their workers never run.
  const batches = new Map(rows.flatMap((row) => (row.reservationId ? [[row.reservationId, row.workspaceId] as const] : [])));
  for (const [reservationId, workspaceId] of batches) await settleBatch(reservationId, workspaceId).catch(() => undefined);
  return rows.map((row) => row.id);
}

/** Scene numbers (1-based) of these scenes that already have a take being generated. */
async function busyScenes(db: Tx, projectId: string, sceneIds: string[]): Promise<number[]> {
  if (sceneIds.length === 0) return [];
  const rows = await db<{ position: number }[]>`
    SELECT DISTINCT s.position FROM studio_takes t JOIN studio_scenes s ON s.id = t.scene_id
    WHERE t.project_id = ${projectId} AND t.scene_id = ANY(${sceneIds}::uuid[]) AND t.status IN ${db(ACTIVE_TAKE as TakeRow['status'][])}
    ORDER BY s.position`;
  return rows.map((row) => row.position + 1);
}

const busyError = (positions: number[]): AppError =>
  AppError.conflict(
    `Scene ${positions.join(', ')} ${positions.length === 1 ? 'is' : 'are'} already generating. Wait for ${positions.length === 1 ? 'it' : 'them'} to finish, or press Stop first.`,
  );

/** Refuses to start a second generation for a scene that is already generating. */
export async function assertScenesIdle(projectId: string, sceneIds: string[]): Promise<void> {
  // Same query outside a transaction (a TransactionSql is the plain tagged template plus savepoint).
  const busy = await busyScenes(sql as unknown as Tx, projectId, sceneIds);
  if (busy.length) throw busyError(busy);
}

/**
 * Finished (not running) takes of these scenes, or of the whole project. Read
 * before their scenes are deleted: the rows cascade away, the files do not.
 * Running takes clean up after themselves when their worker sees them canceled.
 */
export async function finishedTakeIds(projectId: string, sceneIds?: string[]): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM studio_takes WHERE project_id = ${projectId} AND status NOT IN ${sql(ACTIVE_TAKE as TakeRow['status'][])}
      ${sceneIds ? sql`AND scene_id = ANY(${sceneIds}::uuid[])` : sql``}`;
  return rows.map((row) => row.id);
}

/** Removes takes' stored files (keyframe, clip, poster, audio) from the bucket. */
export async function dropTakeFiles(workspaceId: string, projectId: string, takeIds: string[]): Promise<void> {
  for (const takeId of takeIds) {
    await deletePrefix(`${keys.studio(workspaceId, projectId)}/takes/${takeId}/`).catch((error: unknown) => logger.warn({ err: error, takeId }, 'take files not deleted'));
  }
}

/** keep = stop the assembly but publish what's done so far as a playable preview. */
export async function cancel(auth: AuthContext, workspaceId: string, projectId: string, keep = false) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  // Everything that costs stops: takes still filming are cancelled (the engine is told to stop on its
  // next poll; only stages it already rendered are charged), and the cut stops (keep = preview what's done).
  const canceled = await cancelActive(projectId);
  if (project.status === 'ASSEMBLING') {
    await sql`UPDATE studio_projects SET cancel_requested = true, cancel_keep = ${keep} WHERE id = ${projectId}`;
    // No live worker on this cut (lost to a restart / crash): nobody would answer the flag, so it is paused here.
    if (!(await assemblyRunning(projectId))) {
      await pauseInterruptedAssembly({ id: projectId, workspaceId, outputKey: project.outputKey, assemblyReservationId: project.assemblyReservationId });
    }
  }
  // Batches whose remaining takes were all canceled are settled now (the workers may never pick them up again).
  const batches = await sql<{ reservationId: string }[]>`SELECT DISTINCT reservation_id FROM studio_takes WHERE project_id = ${projectId} AND reservation_id IS NOT NULL AND settled = false`;
  for (const batch of batches) await settleBatch(batch.reservationId, workspaceId).catch(() => undefined);
  logger.info({ projectId, canceled }, 'studio work canceled');
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ assets */

export async function createAsset(auth: AuthContext, workspaceId: string, projectId: string, input: CreateAssetInput) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  if (input.role === 'VIDEO') {
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM studio_assets WHERE project_id = ${projectId} AND role = 'VIDEO'`;
    if (count >= 40) throw AppError.badRequest('A project can hold up to 40 reference videos. Remove some first.');
  }
  if (input.role === 'PHOTO') {
    const { limits } = await getStudioSettings();
    const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM studio_assets WHERE project_id = ${projectId} AND role = 'PHOTO'`;
    if (count >= limits.maxPhotos) throw AppError.badRequest(`A project can hold up to ${limits.maxPhotos} photos. Remove some first.`);
  }
  await assertStorage(auth, input.size, 'this upload');
  const meta = { ...input.meta, ...(input.role === 'PHOTO' && input.meta.subject === undefined ? { subject: true } : {}) };
  const [asset] = await sql<AssetRow[]>`
    INSERT INTO studio_assets (project_id, workspace_id, role, key, name, content_type, size, meta)
    VALUES (${projectId}, ${workspaceId}, ${input.role}, '', ${input.fileName}, ${input.contentType}, ${input.size}, ${json(meta)})
    RETURNING *`;
  const key = keys.studioAsset(workspaceId, projectId, asset!.id, input.fileName);
  await sql`UPDATE studio_assets SET key = ${key} WHERE id = ${asset!.id}`;
  // Big files go in parts (each retried on its own, a stalled one never holds the whole upload):
  // a rendered lyric video is 100+ MB, too much for one request over a phone or home connection.
  if (input.parts && input.size > PART_SIZE * 2) {
    const multipart = await startMultipart(key, input.contentType, input.size);
    return { asset: await assetView({ ...asset!, key }), uploadUrl: null, multipart };
  }
  return { asset: await assetView({ ...asset!, key }), uploadUrl: await presignPut(key, input.contentType), multipart: null };
}

export async function completeAsset(auth: AuthContext, workspaceId: string, projectId: string, assetId: string, multipart: { uploadId?: string | undefined; parts?: { partNumber: number; etag: string }[] | undefined } = {}) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  const [asset] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${assetId} AND project_id = ${projectId}`;
  if (!asset) throw AppError.notFound('File');
  // Sent in parts: stitched into the file now (the key is the asset's own, never the client's).
  if (multipart.uploadId && multipart.parts?.length && asset.status !== 'READY') await completeMultipart(asset.key, multipart.uploadId, multipart.parts);
  const head = await headObject(asset.key);
  if (!head) throw AppError.badRequest('The file has not finished uploading.');
  if (head.size !== Number(asset.size)) throw AppError.badRequest('The uploaded file size does not match. Upload it again.');
  // Counted against the project's creator; the database refuses it when their storage is full.
  await trackUpload(asset.key, head.size, () => removeAsset(projectId, assetId));
  await sql`UPDATE studio_assets SET status = 'READY' WHERE id = ${assetId}`;
  if (asset.role === 'MUSIC') {
    // One soundtrack per project: the new upload replaces the old one.
    const previous = project.musicAssetId && project.musicAssetId !== assetId ? project.musicAssetId : null;
    await sql`UPDATE studio_projects SET music_asset_id = ${assetId}, updated_at = now() WHERE id = ${projectId}`;
    if (previous) await removeAsset(projectId, previous);
    // Capture links play a light MP3 copy (made in the background when the super admin set it to AUTO).
    void queueLightCopy(assetId);
  }
  return fullView(await loadProject(workspaceId, projectId));
}

export async function updateAsset(auth: AuthContext, workspaceId: string, projectId: string, assetId: string, patch: { subject?: boolean | undefined; caption?: string | undefined }) {
  await access(auth, workspaceId, true);
  await loadProject(workspaceId, projectId);
  const [asset] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${assetId} AND project_id = ${projectId}`;
  if (!asset) throw AppError.notFound('File');
  const meta = { ...asset.meta, ...(patch.subject !== undefined ? { subject: patch.subject } : {}), ...(patch.caption !== undefined ? { caption: patch.caption } : {}) };
  await sql`UPDATE studio_assets SET meta = ${json(meta)} WHERE id = ${assetId}`;
  return fullView(await loadProject(workspaceId, projectId));
}

async function removeAsset(projectId: string, assetId: string): Promise<void> {
  const [asset] = await sql<AssetRow[]>`DELETE FROM studio_assets WHERE id = ${assetId} AND project_id = ${projectId} RETURNING *`;
  if (!asset) return;
  await sql`UPDATE studio_scenes SET photo_asset_ids = array_remove(photo_asset_ids, ${assetId}::uuid) WHERE project_id = ${projectId}`;
  // Music video characters reference photos / videos too.
  await sql`UPDATE mv_characters SET media_asset_ids = array_remove(media_asset_ids, ${assetId}::uuid) WHERE project_id = ${projectId} AND ${assetId}::uuid = ANY(media_asset_ids)`;
  await sql`UPDATE studio_projects SET music_asset_id = NULL WHERE id = ${projectId} AND music_asset_id = ${assetId}`;
  if (asset.key) await deleteObject(asset.key);
  await removeLightCopy(asset);
}

export async function deleteAsset(auth: AuthContext, workspaceId: string, projectId: string, assetId: string) {
  await access(auth, workspaceId, true);
  assertEditable(await loadProject(workspaceId, projectId));
  await removeAsset(projectId, assetId);
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ identity */

async function subjectPhotos(projectId: string): Promise<AssetRow[]> {
  const photos = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE project_id = ${projectId} AND role = 'PHOTO' AND status = 'READY' ORDER BY created_at`;
  return photos.filter((photo) => photo.meta.subject !== false);
}

export async function analyzeIdentity(auth: AuthContext, workspaceId: string, projectId: string, ip: string | null) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  const photos = await subjectPhotos(projectId);
  if (photos.length === 0) throw AppError.badRequest('Upload at least one photo of yourself (marked "This is me") first.');
  const { costs } = await getStudioSettings();
  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_IDENTITY', costs.identity, { projectId, photos: photos.length });
  try {
    const result = await runIdentity(photos.map((photo) => photo.key));
    const chosen = result.bestPhotos.length ? result.bestPhotos.map((index) => photos[index]!.id) : photos.slice(0, 4).map((photo) => photo.id);
    const identity: Identity = { profile: result.profile, photoAssetIds: chosen, notes: result.notes, samePerson: result.samePerson, analyzedAt: new Date().toISOString(), engine: result.engine };
    await settleSystem(reservation.id, workspaceId, costs.identity, `AI video · ${project.title.slice(0, 60)}: identity profile`);
    await sql`
      UPDATE studio_projects SET identity = ${json(identity)}, consent_at = now(), consent_ip = ${ip}, tokens_charged = tokens_charged + ${reservation.unmetered ? 0 : costs.identity}, updated_at = now()
      WHERE id = ${projectId}`;
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  }
  return fullView(await loadProject(workspaceId, projectId));
}

/** Creator edits to the written profile (e.g. "I'm 1.88 m, athletic"). */
export async function updateIdentityProfile(auth: AuthContext, workspaceId: string, projectId: string, profile: string) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  if (!project.identity) throw AppError.badRequest('Analyse your photos first.');
  await sql`UPDATE studio_projects SET identity = ${json({ ...project.identity, profile })}, updated_at = now() WHERE id = ${projectId}`;
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ scenes */

/** Writes the shot list; returns the finished takes of removed scenes (their files go after commit). */
async function writeScenes(tx: Tx, projectId: string, scenes: SceneInput[], validPhotos: Set<string>): Promise<string[]> {
  const keep = scenes.flatMap((scene) => (scene.id ? [scene.id] : []));
  const dropped = await tx<{ id: string }[]>`
    SELECT id FROM studio_takes WHERE project_id = ${projectId} AND status NOT IN ${tx(ACTIVE_TAKE as TakeRow['status'][])} AND NOT (scene_id = ANY(${keep}::uuid[]))`;
  // Removed scenes go (with their takes); running takes on them are canceled first.
  await tx`UPDATE studio_takes SET status = 'CANCELED', finished_at = now()
    WHERE project_id = ${projectId} AND status IN ${tx(ACTIVE_TAKE as TakeRow['status'][])} AND NOT (scene_id = ANY(${keep}::uuid[]))`;
  await tx`DELETE FROM studio_scenes WHERE project_id = ${projectId} AND NOT (id = ANY(${keep}::uuid[]))`;
  for (const [position, scene] of scenes.entries()) {
    const photos = scene.photoAssetIds.filter((id) => validPhotos.has(id));
    const values = {
      description: scene.description,
      prompt: scene.prompt ?? null,
      shot: scene.shot,
      transition: scene.transition,
      durationSec: scene.durationSec,
      featuresSubject: scene.featuresSubject,
      lipSync: scene.lipSync && scene.featuresSubject,
    };
    const updated = scene.id
      ? await tx`UPDATE studio_scenes SET ${tx(values)}, position = ${position}, photo_asset_ids = ${photos}::uuid[], updated_at = now() WHERE id = ${scene.id} AND project_id = ${projectId} RETURNING id`
      : [];
    if (updated.length === 0) {
      await tx`
        INSERT INTO studio_scenes (project_id, position, description, prompt, shot, transition, duration_sec, features_subject, lip_sync, photo_asset_ids)
        VALUES (${projectId}, ${position}, ${values.description}, ${values.prompt}, ${values.shot}, ${values.transition}, ${values.durationSec},
          ${values.featuresSubject}, ${values.lipSync}, ${photos}::uuid[])`;
    }
  }
  return dropped.map((row) => row.id);
}

export async function saveScenes(auth: AuthContext, workspaceId: string, projectId: string, scenes: SceneInput[]) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  const { limits } = await getStudioSettings();
  if (scenes.length > limits.maxScenes) throw AppError.badRequest(`A project can have up to ${limits.maxScenes} scenes.`);
  const photos = await sql<{ id: string }[]>`SELECT id FROM studio_assets WHERE project_id = ${projectId} AND role = 'PHOTO'`;
  const dropped = await sql.begin((tx) => writeScenes(tx, projectId, scenes, new Set(photos.map((photo) => photo.id))));
  await dropTakeFiles(workspaceId, projectId, dropped);
  await sql`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
  return fullView(await loadProject(workspaceId, projectId));
}

export async function direct(auth: AuthContext, workspaceId: string, projectId: string, mode: 'plan' | 'refine', sceneCount?: number) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  const [existing, photos, music, settings] = await Promise.all([
    sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`,
    sql<AssetRow[]>`SELECT * FROM studio_assets WHERE project_id = ${projectId} AND role = 'PHOTO' AND status = 'READY' ORDER BY created_at`,
    project.musicAssetId ? sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${project.musicAssetId}` : Promise.resolve([] as AssetRow[]),
    getStudioSettings(),
  ]);
  if (mode === 'plan' && project.kind === 'AI_VIDEO' && !project.brief.script?.trim()) throw AppError.badRequest('Write the script first.');
  if (mode === 'refine' && existing.length === 0) throw AppError.badRequest('Add at least one scene description first.');
  if (mode === 'plan' && project.kind === 'MUSIC_VIDEO' && !project.brief.style?.trim() && existing.length === 0) throw AppError.badRequest('Describe the video (story, places, mood) first.');

  const scenePhotos = photos.filter((photo) => photo.meta.subject === false);
  const songSeconds = music[0]?.meta.durationSec ? music[0].meta.durationSec - (project.brief.songStart ?? 0) : undefined;
  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_DIRECTOR', settings.costs.director, { projectId, mode });
  try {
    const plan = await planScenes({
      // Commercials plan through their own director (commercials/adDirector.ts); here they read like an AI video.
      kind: project.kind === 'COMMERCIAL' ? 'AI_VIDEO' : project.kind,
      aspect: project.aspect,
      style: project.brief.style,
      identity: project.identity?.profile ?? (await meContext(project.createdById ?? auth.userId))?.description,
      script: project.kind === 'AI_VIDEO' ? project.brief.script : project.brief.style,
      ...(mode === 'refine' ? { scenes: existing.map((scene) => ({ description: scene.description, shot: scene.shot, transition: scene.transition, durationSec: scene.durationSec })) } : {}),
      targetSeconds: songSeconds,
      sceneCount: mode === 'refine' ? existing.length : sceneCount,
      photoCaptions: scenePhotos.map((photo) => photo.meta.caption || photo.name),
    });
    const next: SceneInput[] = plan.scenes.slice(0, settings.limits.maxScenes).map((scene, index) => {
      const keepId = mode === 'refine' ? existing[index]?.id : undefined;
      const photo = scene.photoIndex >= 0 ? scenePhotos[scene.photoIndex] : undefined;
      return {
        ...(keepId ? { id: keepId } : {}),
        description: scene.description.slice(0, 1000),
        prompt: scene.prompt.slice(0, 2000),
        shot: scene.shot,
        transition: scene.transition,
        durationSec: scene.durationSec,
        featuresSubject: scene.featuresSubject,
        lipSync: project.kind === 'MUSIC_VIDEO' && scene.lipSync && scene.featuresSubject,
        photoAssetIds: mode === 'refine' ? (existing[index]?.photoAssetIds ?? []) : photo ? [photo.id] : [],
      };
    });
    const dropped = await sql.begin((tx) => writeScenes(tx, projectId, next, new Set(photos.map((photo) => photo.id))));
    await dropTakeFiles(workspaceId, projectId, dropped);
    await settleSystem(reservation.id, workspaceId, settings.costs.director, `AI video · ${project.title.slice(0, 60)}: shot list (${next.length} scenes)`);
    await sql`
      UPDATE studio_projects SET tokens_charged = tokens_charged + ${reservation.unmetered ? 0 : settings.costs.director},
        engine_log = engine_log || ${json([{ at: new Date().toISOString(), stage: 'DIRECTOR', engine: plan.engine, ms: 0, detail: `${mode}: ${next.length} scene(s)` }])}, updated_at = now()
      WHERE id = ${projectId}`;
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  }
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ takes */

/** The seconds to film for a scene: all of it, and more when it plays faster than it was filmed (never for singing, which plays at 1×). */
export const footageFor = (scene: Pick<SceneRow, 'durationSec' | 'lipSync' | 'edits'>): number =>
  scene.lipSync ? scene.durationSec : Math.min(Math.max(10, scene.durationSec), Math.round(scene.durationSec * Math.max(1, parseEdits(scene.edits).speed) * 100) / 100);

/** The script loop's verdict for the card: passed, needs the artist, being read now, or never read. */
function scriptCheckView(scene: SceneRow) {
  const check = currentCheck(scene);
  const busy = reading.has(scene.id);
  if (!check) return busy ? { reading: true, verdict: null, issues: [], moments: [], scores: null, rounds: 0, restorable: false } : null;
  return { reading: busy, verdict: check.verdict, issues: check.issues, moments: check.moments, scores: check.scores, rounds: check.rounds, restorable: Boolean(check.was) };
}

export async function generate(auth: AuthContext, workspaceId: string, projectId: string, sceneIds: string[], takesPerScene: number, dryRun: boolean) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  // The project's own video models (when the team allows choosing): priced here, frozen into every take's spec.
  const videoSettings = await getVideoModelSettings();
  const modelPicks = videoSettings.userChoice && project.modelPicks && Object.keys(project.modelPicks).length ? project.modelPicks : undefined;
  const settings = withModelPicks(await getStudioSettings(), modelPicks, videoSettings);
  if (takesPerScene > settings.limits.maxTakesPerRequest) throw AppError.badRequest(`Up to ${settings.limits.maxTakesPerRequest} takes per scene at a time.`);
  const all = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`;
  const wanted = all.filter((scene) => sceneIds.includes(scene.id));
  if (wanted.length === 0) throw AppError.badRequest('Choose at least one scene.');
  // The last door before video tokens are spent: a music video script that never came out of the director's
  // loop (musicvideo/scriptReady.ts) is not filmed, whichever button or route asked for it.
  if (project.kind === 'MUSIC_VIDEO' && !dryRun) {
    const unread = wanted.filter((scene) => !readyToFilm(scene));
    if (unread.length) {
      throw new AppError(409, 'SCRIPT_NOT_READY', `Scene ${unread.map((scene) => all.indexOf(scene) + 1).join(', ')}: the script has not been checked yet, so nothing was filmed and no video tokens were used. Press Generate on the scene to check it.`, { sceneId: unread[0]!.id, unavailable: false });
    }
  }

  const assets = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE project_id = ${projectId} AND status = 'READY'`;
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const projectIdentityKeys = (project.identity?.photoAssetIds ?? []).flatMap((id) => (byId.get(id) ? [byId.get(id)!.key] : []));
  // @me: the creator's saved likeness stands in when the project has no identity of its own
  // (and is what any scene written with "@me" is about).
  const me = await meContext(project.createdById ?? auth.userId);
  const identityKeys = projectIdentityKeys.length ? projectIdentityKeys : (me?.referenceKeys ?? []);
  const identityProfile = project.identity?.profile ?? me?.description;
  const music = project.musicAssetId ? byId.get(project.musicAssetId) : undefined;
  const starts = sceneStarts(all);

  // A scene whose script has a cast member (or the artist) in it but nobody ticked would be filmed
  // with no identity at all: a stranger. Its cast is read from its words first (and saved).
  if (project.kind === 'MUSIC_VIDEO') await fillImpliedCast(projectId, wanted, !dryRun);
  // The song's analysis (tempo, sections, energy) so each shot moves with its part of the song.
  const analysis = project.kind === 'MUSIC_VIDEO' && project.musicAssetId ? await songAnalysis(projectId, project.musicAssetId) : null;
  const [mvOptions] =
    project.kind === 'MUSIC_VIDEO'
      ? await sql<{ creativeMode: boolean; cameraEnergy: 'natural' | 'bold' | 'wild' | null; visualStyle: TakeSpec['visual'] | null; direction: unknown; voice: Parameters<typeof placeText>[1] }[]>`
          SELECT creative_mode, camera_energy, visual_style, direction, lyrics -> 'voice' AS voice FROM mv_projects WHERE project_id = ${projectId}`
      : [];
  // Cast background + shoot location (the artist's choice, or the song's regional cue) on every shot.
  const place = mvOptions ? placeText(parseDirection(mvOptions.direction), mvOptions.voice ?? null) : '';
  const look = mvOptions ? parseDirection(mvOptions.direction).look : 'natural';
  // What the reviewer learned from this video's earlier shots (and across many): at most 3 per shot family.
  const learned =
    project.kind === 'MUSIC_VIDEO'
      ? {
          performance: await lessonsForShot(projectId, { lipSync: true }),
          kinetic: await lessonsForShot(projectId, { shot: 'orbit-360' }),
          story: await lessonsForShot(projectId, {}),
        }
      : null;
  // Lyrics moved onto the edited mix's timeline (the transcript is timed on the original song;
  // after DAW cuts the words under a shot are different).
  const mixLines = project.kind === 'MUSIC_VIDEO' ? (await songContext(projectId, { analyse: false })).lines : [];
  /** The lyric lines sung inside [start, start + seconds) of the mix, timed from the shot start. */
  const sungIn = (start: number, seconds: number): { text: string; vocals: { start: number; end: number }[] } | null => {
    const lines = mixLines.filter((line) => line.text.trim() && line.end > start && line.start < start + seconds);
    if (!mixLines.length) return null;
    return {
      text: lines.map((line) => line.text.trim()).join(' / '),
      vocals: lines.map((line) => ({ start: Math.max(0, line.start - start), end: Math.min(seconds, line.end - start) })),
    };
  };

  // Music video director: each scene's cast (characters + costume) drives identity; a lip-synced
  // scene also gets its singer's performance capture of the very lines it sings.
  const sungUnder = (sceneId: string): string => {
    const scene = all.find((item) => item.id === sceneId);
    if (!scene) return '';
    return sungIn((project.brief.songStart ?? 0) + (starts[all.indexOf(scene)] ?? 0), scene.durationSec)?.text ?? '';
  };
  // Where each scene sits on the mix (a vibe recorded to this mix gives each scene its own slice of it).
  const sceneAt = (sceneId: string): { start: number; seconds: number } | null => {
    const scene = all.find((item) => item.id === sceneId);
    return scene ? { start: (project.brief.songStart ?? 0) + (starts[all.indexOf(scene)] ?? 0), seconds: scene.durationSec } : null;
  };
  const casts = project.kind === 'MUSIC_VIDEO' ? await sceneCasts(projectId, wanted, sungUnder, { mixKey: music?.key ?? null, at: sceneAt }) : new Map<string, SceneCast>();

  // Character consistency: a cast member without photos would be a different person in every shot.
  const faceless = [...new Set([...casts.values()].flatMap((cast) => cast.missing ?? []))];
  if (faceless.length) {
    const names = faceless.length === 1 ? faceless[0]! : `${faceless.slice(0, -1).join(', ')} and ${faceless.at(-1)!}`;
    throw AppError.badRequest(
      `${names} ${faceless.length === 1 ? 'has' : 'have'} no photos yet, so ${faceless.length === 1 ? 'they' : 'each'} would look like a different person in every scene. ` +
        `Open Characters, add photos or press "Create the look" for ${names}, then generate. Nothing was charged.`,
    );
  }

  // (Places stay consistent through their written description: an earlier generated frame is never fed
  // back in as a reference, it would carry its rendering into every later shot.)
  // Movement flows through the cuts: each shot knows the camera moves either side of it.
  const moveOf = (item: SceneRow | undefined): string | null => {
    if (!item) return null;
    const text = SHOTS[item.lipSync ? lipSafeShot(item.shot) : item.shot].replace(/\.$/, '');
    return clampText(text.charAt(0).toLowerCase() + text.slice(1), 120);
  };
  const flowFor = (scene: SceneRow): TakeSpec['flow'] => {
    const at = all.indexOf(scene);
    const before = moveOf(all[at - 1]);
    const after = moveOf(all[at + 1]);
    return before || after ? { before, after } : undefined;
  };
  // Lip-synced performances: sung from the vocal (default) or filmed then synced (Production options).
  const performanceEngine = mvOptions ? parseDirection(mvOptions.direction).performance : 'sung';

  // Venues stay the same from scene to scene: a REAL photo the artist gave for one scene at a venue
  // is the location reference of every scene shot there (the cast drawn into it). Generated frames
  // never are: they would carry their rendering into every later shot.
  const words = (scene: Pick<SceneRow, 'location'>): string => (scene.location ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // The same place written two ways ("the rooftop" / "rooftop at night, Lagos") is still one set.
  const sameVenue = (a: string, b: string): boolean => {
    if (!a || !b) return false;
    if (a === b || (Math.min(a.length, b.length) >= 6 && (a.includes(b) || b.includes(a)))) return true;
    const keyWords = (text: string): Set<string> => new Set(text.split(' ').filter((word) => word.length > 2 && !VENUE_FILLER.has(word)));
    const left = keyWords(a);
    const right = keyWords(b);
    const shared = [...left].filter((word) => right.has(word)).length;
    return Math.min(left.size, right.size) >= 2 && shared / Math.min(left.size, right.size) >= 0.75;
  };
  // Each place's MAIN scene: the first one shot there with a real photo, else the first one there.
  // Every scene at a reused background takes its set (the photo, the wording of the place) and, unless
  // its own script changes the clothes, its wardrobe: the same set and the same costumes in every shot.
  const mains: SceneRow[] = [];
  const photoOf = (scene: SceneRow): string | undefined => scene.photoAssetIds.map((id) => byId.get(id)?.key).find(Boolean);
  for (const scene of all) {
    const venue = words(scene);
    if (!venue) continue;
    const at = mains.findIndex((main) => sameVenue(words(main), venue));
    if (at < 0) mains.push(scene);
    else if (!photoOf(mains[at]!) && photoOf(scene)) mains[at] = scene;
  }
  const mainOf = (scene: SceneRow): SceneRow | undefined => mains.find((main) => sameVenue(words(main), words(scene)));
  const venueOf = (scene: SceneRow): string => {
    const main = mainOf(scene);
    return main ? words(main) : words(scene);
  };
  const venuePhotos = new Map<string, string>();
  for (const main of mains) {
    const photo = photoOf(main);
    if (photo) venuePhotos.set(words(main), photo);
  }
  const changesClothes = (scene: SceneRow): boolean => WARDROBE_CHANGE.test(`${scene.description} ${scene.prompt ?? ''}`);
  /** The set + costumes a scene inherits from its place's main scene (nothing for the main scene itself). */
  const setOf = (scene: SceneRow): { venue?: string; wardrobe?: string; main?: number } => {
    const main = mainOf(scene);
    if (!main || main.id === scene.id) return {};
    const place = main.location?.trim() ?? '';
    const time = scene.timeOfDay?.trim() || main.timeOfDay?.trim() || '';
    return {
      ...(place ? { venue: `${place}${time ? `, ${time}` : ''}`.slice(0, 200) } : {}),
      ...(main.costume?.trim() && !changesClothes(scene) ? { wardrobe: main.costume.trim().slice(0, 500) } : {}),
      main: main.position + 1,
    };
  };

  // Venues & props (the VENUES stage): a scene's venue (picked, else the first @venue in its words) and the
  // props it names with @Name. A made venue picture is a design of the set: it guides the first frame's place,
  // and is never animated as the shot itself.
  const setList: SetRow[] = project.kind === 'MUSIC_VIDEO' ? await setRows(projectId).catch(() => []) : [];
  // The accessories store (the creator's own and the app's): named in any script or look, in any kind of project.
  const things = await store(project.createdById ?? auth.userId);
  const propsLine = (props: PickedProp[]): string =>
    props.length ? ` In the shot, exactly as described: ${props.map((prop) => `${prop.name} (${prop.description.trim().slice(0, 180) || 'as named'})`).join('; ')}.` : '';
  const specs = wanted.map((scene) => {
    const cast = casts.get(scene.id);
    const picks = setsForScene(scene, setList, things);
    // Photos of those objects (theirs, or made for the prop): the first frame shows exactly them.
    const propKeys = picks.props.flatMap((prop) => { const key = prop.photoAssetId ? byId.get(prop.photoAssetId)?.key : undefined; return key ? [{ name: prop.name, key }] : []; });
    const venueSet = picks.venue;
    const venuePhoto = venueSet?.photoAssetId ? byId.get(venueSet.photoAssetId)?.key : undefined;
    // The same place at this scene's own hour (the venue is described without one).
    const hour = scene.timeOfDay?.trim().slice(0, 30);
    const venueText = venueSet ? venueWords(venueSet.name, hour, venueSet.description.trim(), scene.setting) : undefined;
    // A place that is not a venue of the video still gets the light and the changes picked for the scene.
    const own = !venueSet && scene.setting ? settingWords(scene.setting) : '';
    const settingLine = own ? ` ${own.charAt(0).toUpperCase()}${own.slice(1)}.` : '';
    if (cast) {
      const ownPhoto = scene.photoAssetIds.map((id) => byId.get(id)?.key).find(Boolean);
      // Borrowed only when the keyframe model composes the cast into it (otherwise it would be the frame itself).
      const borrowed = !ownPhoto && settings.models.keyframe.enabled ? (venuePhoto ?? venuePhotos.get(venueOf(scene))) : undefined;
      const sceneKey = ownPhoto ?? borrowed;
      const set = setOf(scene);
      const venue = venueText ?? set.venue ?? (scene.location?.trim() ? `${scene.location.trim()}${scene.timeOfDay?.trim() ? `, ${scene.timeOfDay.trim()}` : ''}`.slice(0, 200) : undefined);
      const venueDesign = Boolean(venueSet?.generated && sceneKey && sceneKey === venuePhoto);
      // Each person's locked look for the whole video outranks the venue's costume (both hold the outfit steady).
      // Accessories named in a look or in the scene's wardrobe ("@Cuban link chain") are spelled out, so they are drawn exactly.
      const worn = dressed(cast.wardrobeLocked ? cast.wardrobe : (set.wardrobe ?? cast.wardrobe), scene.costume, things, cast.elements.length <= 1);
      const wardrobe = worn.wardrobe ? withoutAt(worn.wardrobe) : undefined;
      if (scene.lipSync && !music) throw AppError.badRequest(`Scene ${scene.position + 1} is lip-synced: upload the song first.`);
      const sceneStart = (project.brief.songStart ?? 0) + (starts[all.indexOf(scene)] ?? 0);
      // Lip-sync audio covers the whole clip the model renders (it can run past the scene; trimmed at assembly).
      const sung = scene.lipSync ? sungIn(sceneStart, Math.max(10, scene.durationSec)) : null;
      // The words heard under the scene itself (not the rendered tail): what the shot answers to.
      const heard = sungIn(sceneStart, scene.durationSec);
      const spec: TakeSpec = {
        kind: project.kind,
        aspect: project.aspect,
        rhythm: rhythmAt(analysis, sceneStart, scene.durationSec),
        ...(place ? { place } : {}),
        creative: mvOptions?.creativeMode ?? false,
        energy: mvOptions?.cameraEnergy ?? 'bold',
        visual: mvOptions?.visualStyle ?? 'human',
        // The first shot of the video is the hook: it has one second to stop the scroll.
        hook: all.indexOf(scene) === 0,
        musicVideo: true,
        description: withoutAt(scene.description),
        // The characters' moves, woven in as human performance direction.
        prompt: withoutAt(withReference(withMoves(scene.prompt ?? scene.description, scene.moves), scene.reference)) + propsLine(picks.props) + settingLine,
        shot: scene.shot,
        // Played faster than it is filmed, a shot uses up more footage than its place on the timeline.
        durationSec: footageFor(scene),
        featuresSubject: cast.referenceKeys.length > 0,
        lipSync: scene.lipSync && cast.referenceKeys.length > 0,
        style: cast.style ?? project.brief.style,
        identityProfile: cast.profile || undefined,
        identityKeys: cast.referenceKeys,
        identityElements: cast.elements.length ? cast.elements : undefined,
        sceneKey,
        // The cast is drawn into the venue photo (their own or the venue's): the place from it, no person.
        ...(sceneKey && cast.referenceKeys.length > 0 ? { sceneIsVenue: true } : {}),
        ...(venueDesign ? { venueDesign: true } : {}),
        ...(venue ? { venue } : {}),
        ...(venueSet?.description.trim() ? { venueFixed: true } : {}),
        ...(propKeys.length ? { propKeys } : {}),
        ...(!scene.lipSync && cast.expression ? { expression: cast.expression } : {}),
        ...(wardrobe ? { wardrobe } : {}),
        // The outfit photos only dress the cast when the scene wears the locked looks (not its own change of clothes).
        ...(cast.wardrobeLocked && !worn.changed && cast.wardrobeKeys?.length ? { wardrobeKeys: cast.wardrobeKeys } : {}),
        ...(scene.lipSync && cast.singing ? { singing: cast.singing } : {}),
        ...(cast.movement ? { movement: cast.movement } : {}),
        ...(cast.motionRef ? { motionRef: cast.motionRef } : {}),
        music: scene.lipSync && music ? { key: music.key, start: sceneStart, ...(sung ? { vocals: sung.vocals } : {}) } : undefined,
        // Danced, vibed or played on screen but not sung: the music under it rides along (engines that
        // take audio move to it; the finished clip is beat-aligned either way).
        ...(() => {
          const groove = grooveKind(`${scene.prompt ?? ''} ${scene.description}`);
          return music && groove && !(scene.lipSync && cast.referenceKeys.length > 0) ? { groove: { key: music.key, start: sceneStart, kind: groove === 'instrument' ? ('instrument' as const) : ('dance' as const) } } : {};
        })(),
        lyric: (heard?.text || scene.lyric || '').slice(0, 400) || undefined,
        performance: scene.lipSync ? { emotion: scene.emotion ?? null, intensity: scene.intensity ?? 2, ...(cast.articulation !== undefined ? { articulation: cast.articulation } : {}) } : undefined,
        ...(modelPicks ? { modelPicks } : {}),
        ...(look === 'glossy' ? { look } : {}),
        performanceEngine,
        ...(() => {
          const flow = flowFor(scene);
          return flow ? { flow } : {};
        })(),
        ...(() => {
          const family = familyOf({ lipSync: scene.lipSync && cast.referenceKeys.length > 0, shot: scene.shot });
          const lessons = learned ? (family === 'performance' ? learned.performance : family === 'kinetic' ? learned.kinetic : learned.story) : [];
          return lessons.length ? { lessons } : {};
        })(),
      };
      return { scene, spec, cost: takeCost(settings, spec) };
    }
    // A real venue photo can be the shot's own first frame; a made one only lends its words (never animated).
    const sceneKey = scene.photoAssetIds.map((id) => byId.get(id)?.key).find(Boolean) ?? (venueSet && !venueSet.generated ? venuePhoto : undefined);
    // A music video scene whose words keep the artist out (a flashback to their birth, someone else's story)
    // never falls back on the artist's likeness.
    const keptOut = project.kind === 'MUSIC_VIDEO' && artistAbsent(`${scene.prompt ?? ''}\n${scene.description}`);
    const featuresSubject = !keptOut && (scene.featuresSubject || mentionsMe(scene.description) || mentionsMe(scene.prompt));
    const needsIdentity = featuresSubject && !sceneKey;
    if (needsIdentity && identityKeys.length === 0) {
      throw AppError.badRequest(`Scene ${scene.position + 1} features you: build your likeness on the My likeness page (or upload photos here and run "Analyse my look"), or attach a scene photo.`);
    }
    if (scene.lipSync && !music) throw AppError.badRequest(`Scene ${scene.position + 1} is lip-synced: upload the song first.`);
    const useLora = needsIdentity && !projectIdentityKeys.length && me?.lora ? me.lora : null;
    const spec: TakeSpec = {
      kind: project.kind,
      aspect: project.aspect,
      description: withoutAt(replaceMe(scene.description)),
      prompt: withoutAt(withReference(withMoves(replaceMe(scene.prompt ?? scene.description), scene.moves), scene.reference)) + propsLine(picks.props) + (venueText ? ` Location: ${venueText}.` : settingLine),
      shot: scene.shot,
      durationSec: scene.durationSec,
      featuresSubject,
      lipSync: scene.lipSync && !keptOut,
      style: project.brief.style,
      identityProfile: featuresSubject ? identityProfile : undefined,
      identityKeys: featuresSubject ? identityKeys : [],
      // The person's real photos as the video model's identity reference too (not only the first
      // frame), so the face holds in every frame of the shot instead of drifting.
      ...(featuresSubject && identityKeys.length ? { identityElements: [{ name: 'the subject', keys: identityKeys.slice(0, 4) }] } : {}),
      sceneKey,
      music: scene.lipSync && music ? { key: music.key, start: (project.brief.songStart ?? 0) + (starts[all.indexOf(scene)] ?? 0) } : undefined,
      ...(useLora ? { likeness: { loraKey: useLora.key, triggerWord: useLora.triggerWord } } : {}),
      ...(modelPicks ? { modelPicks } : {}),
    };
    return { scene, spec, cost: takeCost(settings, spec) };
  });

  const total = specs.reduce((sum, item) => sum + item.cost * takesPerScene, 0);
  const bytes = specs.reduce((sum, item) => sum + (SIZE_ESTIMATE.keyframe + item.spec.durationSec * SIZE_ESTIMATE.videoPerSecond) * takesPerScene, 0);
  const estimate = { takes: specs.length * takesPerScene, tokens: total, bytes: Math.round(bytes), perScene: specs.map((item) => ({ sceneId: item.scene.id, tokensPerTake: item.cost })) };
  if (dryRun) return { estimate, project: null };
  if (!fal.falConfigured()) throw new AppError(503, 'INTERNAL_ERROR', `Video generation is not switched on yet (the ${ENGINE_NAME} is not connected). Ask the platform operator.`);
  // One generation per scene at a time: a double click must not pay for two videos.
  await assertScenesIdle(projectId, specs.map((item) => item.scene.id));
  await assertStorage(auth, bytes, 'these takes');

  // A failed take of the same scene and the very same spec already paid the engine for its first
  // frame: the next take starts from it instead of paying for it again (same script = same frame).
  const savedFrames = new Map<string, { keyframeKey: string; outputs: Record<string, unknown> }>();
  for (const item of specs) {
    const [failed] = await sql<{ keyframeKey: string; outputs: Record<string, unknown> }[]>`
      SELECT keyframe_key, outputs FROM studio_takes
      WHERE scene_id = ${item.scene.id} AND status = 'FAILED' AND keyframe_key IS NOT NULL AND outputs ? 'KEYFRAME' AND spec = ${json(item.spec)}::jsonb
        -- (A frame refused for showing somebody else is drawn again, never reused.)
        AND coalesce(error, '') NOT LIKE ${`${FRAME_REFUSED}%`}
      ORDER BY created_at DESC LIMIT 1`;
    if (failed && !wrongShape(failed.outputs['KEYFRAME'], ASPECTS[project.aspect].model)) savedFrames.set(item.scene.id, failed);
  }

  // Slow motion the director asked for is filmed slow now: scenes planned to have normal footage slowed
  // down (14 pictures a second: it stutters and drags) play at their real speed from this take on.
  if (project.kind === 'MUSIC_VIDEO') {
    await sql`
      UPDATE studio_scenes SET edits = jsonb_set(edits, '{speed}', '1'::jsonb)
      WHERE id = ANY(${specs.map((item) => item.scene.id)}::uuid[]) AND prompt LIKE '%Shot to be played in slow motion%' AND (edits ->> 'speed')::float IN (0.5, 0.6)`;
  }

  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_TAKES', total, { projectId, scenes: specs.length, takesPerScene });
  const ids: string[] = [];
  const reused: { takeId: string; from: string }[] = [];
  try {
    await sql.begin(async (tx) => {
      // Checked again under a per-project lock: two requests arriving together are serialised,
      // the second sees the first one's takes and is refused (its reservation is released below).
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`studio-takes:${projectId}`}))`;
      const busy = await busyScenes(tx, projectId, specs.map((item) => item.scene.id));
      if (busy.length) throw busyError(busy);
      for (const item of specs) {
        for (let index = 0; index < takesPerScene; index += 1) {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO studio_takes (scene_id, project_id, workspace_id, spec, cost, reservation_id)
            VALUES (${item.scene.id}, ${projectId}, ${workspaceId}, ${json(item.spec)}, ${item.cost}, ${reservation.id}) RETURNING id`;
          ids.push(row!.id);
          const saved = savedFrames.get(item.scene.id);
          if (saved) {
            const to = keys.studioTake(workspaceId, projectId, row!.id, 'keyframe.png');
            await tx`UPDATE studio_takes SET keyframe_key = ${to}, outputs = ${json({ KEYFRAME: saved.outputs['KEYFRAME'] })} WHERE id = ${row!.id}`;
            reused.push({ takeId: row!.id, from: saved.keyframeKey });
          }
        }
      }
    });
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  }
  // The reused first frames are copied into the new takes (the failed take can be deleted later); if a
  // copy fails the take simply makes its own frame.
  for (const item of reused) {
    const to = keys.studioTake(workspaceId, projectId, item.takeId, 'keyframe.png');
    await copyObject(item.from, to).catch(async (error: unknown) => {
      logger.warn({ err: error, takeId: item.takeId }, 'saved first frame not copied; the take makes a new one');
      await sql`UPDATE studio_takes SET keyframe_key = NULL, outputs = NULL WHERE id = ${item.takeId}`;
    });
  }
  await sql`UPDATE studio_projects SET updated_at = now(), status = CASE WHEN status = 'FAILED' THEN 'DRAFT' ELSE status END WHERE id = ${projectId}`;
  for (const id of ids) await enqueueTake(id);
  return { estimate, project: await fullView(await loadProject(workspaceId, projectId)) };
}

/**
 * Resumes a failed take from its saved fal.ai results: finished stages are
 * reused (fal.ai is not charged again), only what's left runs. Tokens are
 * reserved again and charged only if the take finishes.
 */
export async function resumeTake(auth: AuthContext, workspaceId: string, projectId: string, takeId: string) {
  await access(auth, workspaceId, true);
  await loadProject(workspaceId, projectId);
  const [take] = await sql<TakeRow[]>`SELECT * FROM studio_takes WHERE id = ${takeId} AND project_id = ${projectId}`;
  if (!take) throw AppError.notFound('Take');
  if (take.status !== 'FAILED') throw AppError.badRequest('Only failed takes can be resumed.');
  await assertScenesIdle(projectId, [take.sceneId]);
  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_TAKES', take.cost, { projectId, resume: takeId });
  // Only the first of two quick clicks flips FAILED → QUEUED; the other is released.
  const resumed = await sql`
    UPDATE studio_takes SET status = 'QUEUED', error = NULL, finished_at = NULL, settled = false, reservation_id = ${reservation.id}
    WHERE id = ${takeId} AND status = 'FAILED' RETURNING id`;
  if (resumed.length === 0) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw AppError.conflict('This take is already being resumed.');
  }
  await enqueueTake(takeId);
  return fullView(await loadProject(workspaceId, projectId));
}

/**
 * A scene's start inside its clip follows the picked take's beat alignment (studio/beatAlign.ts),
 * unless the artist set their own: only a trim equal to the previous take's alignment (or none) is
 * replaced. Never throws.
 */
export async function followBeatAlign(sceneId: string, previousTakeId: string | null, nextTakeId: string | null): Promise<void> {
  try {
    const [row] = await sql<{ trimIn: number | null; previous: number | null; next: number | null }[]>`
      SELECT (s.edits ->> 'trimIn')::real AS trim_in,
        (SELECT (t.spec -> 'align' ->> 'trimIn')::real FROM studio_takes t WHERE t.id = ${previousTakeId}::uuid) AS previous,
        (SELECT (t.spec -> 'align' ->> 'trimIn')::real FROM studio_takes t WHERE t.id = ${nextTakeId}::uuid) AS next
      FROM studio_scenes s WHERE s.id = ${sceneId}`;
    if (!row) return;
    const current = Number(row.trimIn ?? 0);
    if (Math.abs(current - Number(row.previous ?? 0)) > 0.001) return; // the artist's own trim stays
    const next = Number(row.next ?? 0);
    if (Math.abs(next - current) < 0.001) return;
    await sql`UPDATE studio_scenes SET edits = jsonb_set(COALESCE(edits, '{}'::jsonb), '{trimIn}', to_jsonb(${next}::real)), updated_at = now() WHERE id = ${sceneId}`;
  } catch (error) {
    logger.warn({ err: error, sceneId }, 'beat alignment not applied');
  }
}

export async function selectTake(auth: AuthContext, workspaceId: string, projectId: string, takeId: string) {
  await access(auth, workspaceId, true);
  assertEditable(await loadProject(workspaceId, projectId));
  const [take] = await sql<TakeRow[]>`SELECT * FROM studio_takes WHERE id = ${takeId} AND project_id = ${projectId}`;
  if (!take) throw AppError.notFound('Take');
  if (take.status !== 'READY') throw AppError.badRequest('Only finished takes can be picked.');
  const [before] = await sql<{ selectedTakeId: string | null }[]>`SELECT selected_take_id FROM studio_scenes WHERE id = ${take.sceneId}`;
  // Picking the selected take again un-picks it.
  const [after] = await sql<{ selectedTakeId: string | null }[]>`
    UPDATE studio_scenes SET selected_take_id = CASE WHEN selected_take_id = ${takeId}::uuid THEN NULL ELSE ${takeId}::uuid END, updated_at = now() WHERE id = ${take.sceneId}
    RETURNING selected_take_id`;
  await followBeatAlign(take.sceneId, before?.selectedTakeId ?? null, after?.selectedTakeId ?? null);
  // A picked lip-synced take starts on its own words, wherever its scene sits now.
  if (after?.selectedTakeId === takeId && take.spec.lipSync && take.spec.musicVideo) {
    const { fitSceneSync } = await import('../musicvideo/fitSync.js');
    await fitSceneSync(projectId, [take.sceneId]);
  }
  return fullView(await loadProject(workspaceId, projectId));
}

export async function deleteTake(auth: AuthContext, workspaceId: string, projectId: string, takeId: string) {
  await access(auth, workspaceId, true);
  assertEditable(await loadProject(workspaceId, projectId));
  const [take] = await sql<TakeRow[]>`SELECT * FROM studio_takes WHERE id = ${takeId} AND project_id = ${projectId}`;
  if (!take) throw AppError.notFound('Take');
  if (ACTIVE_TAKE.includes(take.status)) {
    // Running: cancel (the worker stops the fal request and settles the batch).
    await sql`UPDATE studio_takes SET status = 'CANCELED', finished_at = now() WHERE id = ${takeId}`;
  } else {
    await sql`UPDATE studio_scenes SET selected_take_id = NULL WHERE selected_take_id = ${takeId}`;
    // Keep billed rows for the ledger trail; hide them as CANCELED and drop the files.
    await sql`UPDATE studio_takes SET status = 'CANCELED' WHERE id = ${takeId}`;
    await deletePrefix(`${keys.studio(workspaceId, projectId)}/takes/${takeId}/`).catch(() => undefined);
  }
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ clip edits (CapCut-style) */

/** Saves one scene's clip edits (speed, trim-in, look, adjust, zoom, text). Free: rendered at assembly. */
export async function setClipEdits(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, edits: ClipEdits) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  // Overlay (music video): shown over another scene of this video, which is not itself an overlay; a scene
  // that has overlays on it stays in the sequence. Cut to fit when it is saved: it comes in before it goes.
  if (edits.overlay) {
    if (project.kind !== 'MUSIC_VIDEO') throw AppError.badRequest('Only music video scenes can show over another scene.');
    if (edits.overlay.on === sceneId) throw AppError.badRequest('A scene cannot show over itself.');
    const rows = await sql<{ id: string; position: number; edits: unknown }[]>`SELECT id, position, edits FROM studio_scenes WHERE project_id = ${projectId}`;
    const target = rows.find((row) => row.id === edits.overlay!.on);
    if (!target) throw AppError.badRequest('The scene to show over is not in this video any more.');
    if (overlayOf(target.edits)) throw AppError.badRequest('That scene is itself shown over another one: pick a scene in the sequence.');
    const carrying = rows.filter((row) => overlayOf(row.edits)?.on === sceneId);
    if (carrying.length) throw AppError.badRequest(`Other scenes are shown over this one (${carrying.map((row) => `#${row.position + 1}`).join(', ')}): put them back in the sequence first.`);
    if (edits.overlay.until <= edits.overlay.at + 0.2) edits = { ...edits, overlay: { ...edits.overlay, until: +(edits.overlay.at + 0.5).toFixed(2) } };
  }
  // Music videos: camera moves synced to the song (kick / beat / bar) get their hits from the timeline.
  if (project.kind === 'MUSIC_VIDEO' && edits.camera.some((move) => move.sync !== 'free')) {
    edits = await (await import('../musicvideo/autoTransitions.js')).syncCameraHits(projectId, sceneId, edits);
  }
  const updated = await sql`UPDATE studio_scenes SET edits = ${json(edits)}, updated_at = now() WHERE id = ${sceneId} AND project_id = ${projectId} RETURNING id`;
  if (updated.length === 0) throw AppError.notFound('Scene');
  await sql`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
  return fullView(await loadProject(workspaceId, projectId));
}

/* ------------------------------------------------------------------ post-processing */

export type EditKind = 'remove-text' | 'likeness' | 'fix-artifacts' | 'custom' | 'camera';

/** What every edit keeps, so a targeted fix never turns into a different shot. */
const KEEP = 'Keep everything else exactly as it is: the same people, faces, bodies, wardrobe, motion, timing, camera move, framing, light and background. Real-life look, no added glow or retouching.';

function editInstruction(kind: EditKind, note: string | undefined, references: number, who: string | undefined): string {
  const extra = note?.trim() ? ` ${note.trim()}` : '';
  switch (kind) {
    case 'remove-text':
      return `Remove every subtitle, caption, watermark, logo and any other on-screen text or graphic. Fill those areas with the natural background so nothing looks retouched.${extra} ${KEEP}`;
    case 'likeness': {
      const refs = Array.from({ length: references }, (_, index) => `@Image${index + 1}`).join(', ');
      return `Make ${who ? `${who} (the person in the video)` : 'the person in the video'} look exactly like the person in ${refs}: the same face shape, eyes, nose, lips, jawline, skin tone and skin texture with its real imperfections, hairline and hair, body frame and proportions. Do not beautify.${extra} ${KEEP}`;
    }
    case 'fix-artifacts':
      return `Fix every visual glitch: faces that smear or warp when the head turns, distorted or extra fingers, flickering or blurry teeth and mouth, morphing objects or clothing, sliding feet. The face must stay solid and identical from every angle.${extra} ${KEEP}`;
    default:
      return `${note?.trim() ?? ''} Keep everything not mentioned exactly as it is: same people, motion, timing, camera and light. Real-life look.`.trim();
  }
}

/**
 * Post-processes a finished take into a NEW take (the original stays, so the
 * artist can compare and pick): removes on-screen text, makes a character
 * match their photos, fixes glitches, or follows a free instruction. Lip sync
 * is re-run on the edited clip when the take was lip-synced (the edit can
 * soften mouth shapes). Token-gated like any take; charged only if it lands.
 */
export async function postProcessTake(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  takeId: string,
  input: { kind: EditKind; camera?: ReshootMove | undefined; note?: string | undefined; characterId?: string | undefined; relipSync?: boolean | undefined; dryRun?: boolean | undefined },
) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  const [source] = await sql<TakeRow[]>`SELECT * FROM studio_takes WHERE id = ${takeId} AND project_id = ${projectId}`;
  if (!source) throw AppError.notFound('Take');
  if (source.status !== 'READY' || !source.videoKey) throw AppError.badRequest('Only a finished take can be post-processed.');
  const seconds = source.durationSec ?? source.spec.durationSec;
  if (seconds < 3 || seconds > 10.5) throw AppError.badRequest('Post-processing works on clips of 3 to 10 seconds.');
  if (input.kind === 'custom' && (input.note?.trim().length ?? 0) < 5) throw AppError.badRequest('Describe the change you want (at least a few words).');
  if (input.kind === 'camera' && !input.camera) throw AppError.badRequest('Pick the camera move to re-shoot with.');

  // "Look more like": the character's own reference photos (music video) or the creator's.
  let referenceKeys: string[] = [];
  let who: string | undefined;
  if (input.kind === 'likeness') {
    if (input.characterId) {
      const [character] = await sql<{ name: string; referenceKeys: string[] }[]>`SELECT name, reference_keys FROM mv_characters WHERE id = ${input.characterId} AND project_id = ${projectId}`;
      if (!character) throw AppError.notFound('Character');
      referenceKeys = character.referenceKeys;
      who = character.name;
    } else {
      referenceKeys = source.spec.identityKeys;
    }
    if (referenceKeys.length === 0) throw AppError.badRequest('That character has no reference photos yet: add photos and build the casting sheet first.');
  }

  const settings = await getStudioSettings();
  if (!settings.models.videoEdit.enabled) throw AppError.badRequest('Video post-processing is switched off in the console.');
  const relipSync = (input.relipSync ?? true) && source.spec.lipSync && Boolean(source.spec.music);
  const spec: TakeSpec = {
    ...source.spec,
    lipSync: relipSync,
    edit: {
      sourceTakeId: source.id,
      sourceVideoKey: source.videoKey,
      seconds,
      kind: input.kind,
      ...(input.kind === 'camera' ? { camera: input.camera } : {}),
      // A re-shoot changes only the camera (studio/reshoot.ts); every other edit keeps the camera as it was.
      instruction: clampText(input.kind === 'camera' && input.camera ? reshootInstruction(input.camera, input.note) : editInstruction(input.kind, input.note, Math.min(4, referenceKeys.length), who), 2400),
      referenceKeys: referenceKeys.slice(0, 4),
    },
  };
  const cost = takeCost(settings, spec);
  if (input.dryRun) return { estimate: { tokens: cost }, project: null };
  if (!fal.falConfigured()) throw new AppError(503, 'INTERNAL_ERROR', `Video generation is not switched on yet (the ${ENGINE_NAME} is not connected). Ask the platform operator.`);
  await assertStorage(auth, Math.round(seconds * SIZE_ESTIMATE.videoPerSecond), 'this edit');
  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_TAKES', cost, { projectId, edit: input.kind, sourceTakeId: takeId });
  let id: string;
  try {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO studio_takes (scene_id, project_id, workspace_id, spec, cost, reservation_id)
      VALUES (${source.sceneId}, ${projectId}, ${workspaceId}, ${json(spec)}, ${cost}, ${reservation.id}) RETURNING id`;
    id = row!.id;
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  }
  await enqueueTake(id);
  return { estimate: { tokens: cost }, project: await fullView(await loadProject(workspaceId, projectId)) };
}

/* ------------------------------------------------------------------ assembly */

export async function assemble(auth: AuthContext, workspaceId: string, projectId: string, finishPatch: Partial<Finish> | undefined, dryRun: boolean) {
  await access(auth, workspaceId, true);
  const project = await loadProject(workspaceId, projectId);
  assertEditable(project);
  // The AI-master report is the server's own (never taken from the request).
  const finish: Finish = { ...DEFAULT_FINISH, ...project.finish, ...finishPatch, aiReport: project.finish?.aiReport };
  if (!(finish.look in LOOKS)) finish.look = DEFAULT_FINISH.look;
  const scenes = await sql<(SceneRow & { takeDuration: number | null; takeStatus: string | null })[]>`
    SELECT s.*, t.duration_sec AS take_duration, t.status AS take_status FROM studio_scenes s
    LEFT JOIN studio_takes t ON t.id = s.selected_take_id
    WHERE s.project_id = ${projectId} AND (${project.kind} <> 'MUSIC_VIDEO' OR s.shot_approved_at IS NOT NULL) AND COALESCE(s.edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb
    ORDER BY s.position`;
  if (scenes.length === 0) throw AppError.badRequest('Add scenes and generate takes first.');
  const missing = scenes.filter((scene) => scene.takeStatus !== 'READY').map((scene) => scene.position + 1);
  if (missing.length) throw AppError.badRequest(`Pick a take for every scene first (missing: scene ${missing.join(', ')}). Delete scenes you don't want in the film.`);
  if (project.kind === 'MUSIC_VIDEO' && !project.musicAssetId) throw AppError.badRequest('Upload the song first.');

  const settings = await getStudioSettings();
  // Start / end markers: only the shots inside the range are cut, enhanced and charged.
  if (project.kind === 'MUSIC_VIDEO' && finish.range) {
    const [song] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${project.musicAssetId}`;
    const plan = await syncPlan(projectId, song?.key ?? null, Math.max(0, project.brief.songStart ?? 0)).catch(() => null);
    const froms = plan && plan.shots.length === scenes.length ? plan.shots.map((shot) => shot.songFrom) : sceneStarts(scenes);
    const cuts = cutToRange(scenes.map((scene) => scene.durationSec), froms, finish.range);
    if (cuts.length === 0) throw AppError.badRequest('No locked shot falls inside the start / end markers. Widen the range.');
    const kept = cuts.map((cut) => ({ ...scenes[cut.index]!, durationSec: cut.length }));
    scenes.splice(0, scenes.length, ...kept);
  }
  const total = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
  const upscaleSeconds = finish.enhance && settings.models.upscale.enabled ? scenes.reduce((sum, scene) => sum + Math.ceil(scene.takeDuration ?? scene.durationSec), 0) : 0;
  // Music video foley: AI action sounds per shot, mixed under the song.
  const [mvOptions] = project.kind === 'MUSIC_VIDEO' ? await sql<{ foley: boolean }[]>`SELECT foley FROM mv_projects WHERE project_id = ${projectId}` : [];
  const foleySeconds = mvOptions?.foley && settings.models.foley.enabled ? scenes.reduce((sum, scene) => sum + Math.ceil(scene.durationSec), 0) : 0;
  const tokens = Math.ceil(total / 60) * settings.costs.assemblyPerMinute + upscaleSeconds * settings.costs.upscalePerSecond + foleySeconds * settings.costs.foleyPerSecond;
  // Master + upscaled intermediates are stored with the film.
  const bytes = Math.round(total * (finish.resolution === '2160p' ? SIZE_ESTIMATE.assembly4kPerSecond : SIZE_ESTIMATE.assemblyPerSecond) + upscaleSeconds * SIZE_ESTIMATE.videoPerSecond);
  const estimate = { seconds: total, scenes: scenes.length, upscaleSeconds, foleySeconds, tokens, bytes };
  if (dryRun) return { estimate, project: null };

  await assertStorage(auth, bytes, 'the finished film');
  const { reservation } = await reserveTokens(auth, workspaceId, 'STUDIO_ASSEMBLY', tokens, { projectId, seconds: total, upscaleSeconds });
  const updated = await sql`
    UPDATE studio_projects SET status = 'ASSEMBLING', stage = 'QUEUED', progress = 0, error = NULL, cancel_requested = false, cancel_keep = false,
      finish = ${json(finish)}, assembly_reservation_id = ${reservation.id}, updated_at = now()
    WHERE id = ${projectId} AND status <> 'ASSEMBLING' RETURNING id`;
  if (updated.length === 0) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw AppError.conflict('This film is already being assembled.');
  }
  await enqueueAssembly(projectId);
  return { estimate, project: await fullView(await loadProject(workspaceId, projectId)) };
}
