/**
 * The export room: any stretch of a music video, between the start / end markers the artist dragged on
 * the storyboard, shoot or master timeline, mixed, mastered and exported with their own settings
 * (name, size, aspect / screen, how the picture fills it, frame rate, quality, lyrics, titles, fades,
 * loudness). One row per export in mv_clips (the film itself is never touched); the scene teaser
 * (quickClip.ts) shares the table, the download and the list.
 *
 * WHAT IS IN IT
 *   storyboard / shoot  every scene the markers cover, on the storyboard timeline; a scene with no
 *                       video yet plays as a dark slate (the song carries on) and is reported
 *   master              the locked scenes only, exactly as the master plays them (musicvideo/sync.ts):
 *                       left-out scenes are jumped, lip-synced shots keep their words
 *   The first and last shots are cut exactly at the markers (picture and sound together).
 *
 * HOW IT RENDERS (fast: one pass)
 *   FETCH     the takes, in parallel, cached per take (services/fileCache via downloadToFile)
 *   ANALYSE   each shot's light and colour measured (a few small frames) and matched to the group
 *   RENDER    ONE ffmpeg pass: every take seeked to just what is used (-ss / -t: nothing else is
 *             decoded) → the clip's own edits (speed, reverse) → reframed for the chosen screen (fill
 *             with a focus point, fit on a blurred fill, or fit on black) → exact frame counts →
 *             the camera moves (media/camera.ts) → grade, adjust, effects → its side of the cinematic
 *             transitions → its texts → the lighting match; the shots joined with the shared cut plan
 *             (studio/cutPlan.ts: blends centred on the beat), the project's look, sharpen, grain,
 *             vignette, the lyrics (each scene's look, dragged position), the intro when it falls inside,
 *             fades and the watermark; the song's pieces under it through the mastering desk and
 *             loudness. The master instead encodes every shot then the film again (two encodes);
 *             here the picture is encoded once, at the speed the chosen quality asks for.
 *   FINISH    a thumbnail, the upload, the bill.
 *
 * Live telemetry (mv_clips.telemetry): every stage with its start / end, takes fetched, frames encoded,
 * encode fps, speed × real time, ETA. Stop any time: nothing is charged for a stopped export.
 * Billing: the assembly rate per started minute (as the quick mix), held before, settled when ready.
 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { canBurnSubtitles, ffmpeg, FfmpegError, ffmpegLog, filterPath, FONTS_DIR, probe, subtitlesFilter } from '../media/ffmpeg.js';
import { projectWatermarked, WATERMARK_FILE, watermarkAvailable, watermarkFilters } from '../media/watermark.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { downloadToFile, keys, uploadFile } from '../services/storage.service.js';
import { releaseSystem, reserveTokens, settleSystem, touchReservation } from '../services/token.service.js';
import { assertStorage, SIZE_ESTIMATE } from '../storage/service.js';
import { LOOKS, type Transition } from '../studio/cinema.js';
import { clipFilters, overlayOf, parseEdits, writeTextOverlays, type ClipEdits } from '../studio/clipEdits.js';
import { overlayGraph, overlayHasPicture, overlayInput, overlaysByTarget, withOverlayTexts, type OverlayClip } from '../studio/overlays.js';
import { cinematicSides, joinGraph, planCuts, segmentFrames } from '../studio/cutPlan.js';
import { thumbnail } from '../studio/files.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql, withSqlRetry } from '../studio/sql.js';
import { DEFAULT_FINISH, masterAudioFilters, type Finish, type ProjectRow, type TakeSpec } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { exportTitle } from '../utils/exportTitle.js';
import { logger } from '../utils/logger.js';
import { env } from '../config/env.js';
import { describeError, reportError } from '../services/errorReport.js';
import { directorLook, lyricsAss, parsePlace, projectLook, sceneLook, type LyricCue } from './lyricStyles.js';
import { access, load } from './service.js';
import { songContext } from './songmap.js';
import { cutToRange, syncPlan } from './sync.js';
import { introSeconds, parseTitles, writeCreditsAss, writeOpeningAss, writeOverlayAss } from './titles.js';

/* ------------------------------------------------------------------ settings */

/** Screens: width / height of the picture. */
export const EXPORT_ASPECTS = {
  '16:9': { w: 16, h: 9, label: 'Widescreen · YouTube, TV' },
  '9:16': { w: 9, h: 16, label: 'Vertical · Reels, TikTok, Shorts' },
  '1:1': { w: 1, h: 1, label: 'Square · feeds' },
  '4:5': { w: 4, h: 5, label: 'Portrait · Instagram feed' },
  '4:3': { w: 4, h: 3, label: 'Classic 4:3' },
  '2.39:1': { w: 2.39, h: 1, label: 'Cinema scope' },
} as const;
export type ExportAspect = keyof typeof EXPORT_ASPECTS;
const ASPECT_IDS = Object.keys(EXPORT_ASPECTS) as [ExportAspect, ...ExportAspect[]];

/** Video sizes by their short side. */
export const EXPORT_SIZES = { '480p': 480, '720p': 720, '1080p': 1080, '1440p': 1440, '2160p': 2160 } as const;
export type ExportSize = keyof typeof EXPORT_SIZES;
const SIZE_IDS = Object.keys(EXPORT_SIZES) as [ExportSize, ...ExportSize[]];

/** Quality ↔ speed: the x264 preset and quality per choice. */
export const EXPORT_QUALITY = {
  draft: { preset: 'veryfast', crf: 23, audio: '192k', label: 'Fast draft' },
  balanced: { preset: 'faster', crf: 19, audio: '256k', label: 'Balanced' },
  high: { preset: 'medium', crf: 17, audio: '320k', label: 'High quality' },
} as const;
export type ExportQuality = keyof typeof EXPORT_QUALITY;

export const exportSettingsSchema = z.strictObject({
  aspect: z.enum(ASPECT_IDS),
  size: z.enum(SIZE_IDS).default('1080p'),
  /** How the picture fills a screen of another shape: crop to fill, fit over a blurred fill, fit on black. */
  fit: z.enum(['fill', 'blur', 'black']).default('fill'),
  /** Where a crop keeps the picture (the main character), fractions of the frame. */
  focus: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).default({ x: 0.5, y: 0.42 }),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30)]).default(24),
  quality: z.enum(['draft', 'balanced', 'high']).default('balanced'),
  lyrics: z.boolean().default(true),
  titles: z.boolean().default(true),
  fadeIn: z.boolean().default(true),
  fadeOut: z.boolean().default(true),
  /** Integrated loudness target (LUFS): −14 streaming, −16 Apple, −9 loud club. */
  loudness: z.number().min(-24).max(-8).default(-14),
});
export type ExportSettings = z.infer<typeof exportSettingsSchema>;

export const EXPORT_STAGES = ['STORYBOARD', 'SHOOT', 'MASTER'] as const;
export type ExportStage = (typeof EXPORT_STAGES)[number];

/** The output frame for the settings (even sides; the short side is the size). */
export function exportFrame(settings: Pick<ExportSettings, 'aspect' | 'size'>): { width: number; height: number } {
  const { w, h } = EXPORT_ASPECTS[settings.aspect];
  const short = EXPORT_SIZES[settings.size];
  const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);
  return w >= h ? { width: even((short * w) / h), height: short } : { width: short, height: even((short * h) / w) };
}

/* ------------------------------------------------------------------ the shots in the range */

interface RangeShot {
  sceneId: string;
  position: number;
  lipSync: boolean;
  /** Seconds seen in the export. */
  length: number;
  /** Seconds cut off the shot's start by the start marker. */
  head: number;
  /** Where its song piece starts (seconds after the song start). */
  songFrom: number;
  /** Where it starts on the timeline the markers are on. */
  timelineFrom: number;
  edits: ClipEdits;
  transition: Transition;
  subtitles: boolean | null;
  lyricStyle: string | null;
  lyricLook: unknown;
  lyricPlace: unknown;
  take: { key: string } | null;
  /** Scenes / text cards shown over this shot (their texts are already in `edits`), and the scene's full length. */
  overlays: OverlayClip[];
  sceneLength: number;
}

interface SceneRead {
  id: string;
  position: number;
  durationSec: string | number;
  lipSync: boolean;
  transition: string;
  edits: unknown;
  subtitles: boolean | null;
  lyricStyle: string | null;
  lyricLook: unknown;
  lyricPlace: unknown;
  locked: boolean;
  videoKey: string | null;
  takeStatus: string | null;
  spec: TakeSpec | null;
}

async function readScenes(projectId: string): Promise<SceneRead[]> {
  return sql<SceneRead[]>`
    SELECT s.id, s.position, s.duration_sec, s.lip_sync, s.transition, s.edits, s.subtitles, s.lyric_style, s.lyric_look, s.lyric_place,
      (s.shot_approved_at IS NOT NULL) AS locked, t.video_key, t.status AS take_status, t.spec
    FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id
    WHERE s.project_id = ${projectId} ORDER BY s.position`;
}

/**
 * The shots between the markers. Storyboard / shoot: every scene on the storyboard timeline (planned
 * places), cut at the markers; master: the locked shots on the song (cutToRange), as the master plays.
 */
async function shotsInRange(project: ProjectRow, stage: ExportStage, range: { from: number; to: number }): Promise<RangeShot[]> {
  // Overlays are not in the sequence: they are composited onto the scene they show over.
  const [all, overlays] = await Promise.all([readScenes(project.id), overlaysByTarget(project.id)]);
  const rows = all.filter((row) => !overlayOf(row.edits));
  const songStart = Math.max(0, project.brief.songStart ?? 0);
  const [music] = project.musicAssetId ? await sql<{ key: string }[]>`SELECT key FROM studio_assets WHERE id = ${project.musicAssetId}` : [];
  const toShot = (row: SceneRead, cut: { head: number; length: number; songFrom: number; timelineFrom: number }): RangeShot => {
    const on = overlays.get(row.id) ?? [];
    const sceneLength = Number(row.durationSec);
    const edits = withOverlayTexts(parseEdits(row.edits), on, sceneLength);
    return {
      overlays: on,
      sceneLength,
      sceneId: row.id,
      position: row.position,
      lipSync: row.lipSync,
      length: cut.length,
      head: cut.head,
      songFrom: cut.songFrom,
      timelineFrom: cut.timelineFrom,
      edits,
      transition: row.transition as Transition,
      subtitles: row.subtitles,
      lyricStyle: row.lyricStyle,
      lyricLook: row.lyricLook,
      lyricPlace: row.lyricPlace,
      take: row.takeStatus === 'READY' && row.videoKey ? { key: row.videoKey } : null,
    };
  };
  if (stage === 'MASTER') {
    const plan = music ? await syncPlan(project.id, music.key, songStart) : null;
    if (!plan || plan.shots.length === 0) throw AppError.badRequest('Lock at least one scene with a finished video to export from the master.');
    const locked = plan.shots.map((shot) => rows.find((row) => row.id === shot.sceneId)!);
    const cuts = cutToRange(
      locked.map((row) => Number(row.durationSec)),
      plan.shots.map((shot) => shot.songFrom),
      { start: range.from, end: range.to },
    );
    return cuts.map((cut) => toShot(locked[cut.index]!, { head: cut.head, length: cut.length, songFrom: cut.songFrom, timelineFrom: plan.shots[cut.index]!.songFrom }));
  }
  const shots: RangeShot[] = [];
  let planned = 0;
  for (const row of rows) {
    const length = Number(row.durationSec);
    const from = Math.max(planned, range.from);
    const to = Math.min(planned + length, range.to);
    if (to - from >= 0.3) {
      const edits = parseEdits(row.edits);
      // A lip-synced take plays the exact words its mouth was synced to (sync.ts), else its storyboard place.
      let songFrom = planned;
      if (row.lipSync && row.spec?.music && (!music || row.spec.music.key === music.key)) songFrom = Math.max(0, row.spec.music.start - songStart + edits.trimIn * edits.speed);
      const head = from - planned;
      shots.push(toShot(row, { head: +head.toFixed(3), length: +(to - from).toFixed(3), songFrom: +(songFrom + head).toFixed(3), timelineFrom: planned }));
    }
    planned += length;
  }
  return shots;
}

/** The edits as seen from the marker on: trim-in moved on, effects / texts moved earlier (camera: by its clock offset). */
function fromHead(edits: ClipEdits, head: number): ClipEdits {
  if (head <= 0.001) return edits;
  const shift = <T extends { start: number; end: number }>(items: readonly T[]): T[] => items.filter((item) => item.end > head + 0.05).map((item) => ({ ...item, start: Math.max(0, +(item.start - head).toFixed(3)), end: +(item.end - head).toFixed(3) }));
  return { ...edits, trimIn: Math.min(9, +(edits.trimIn + head * edits.speed).toFixed(3)), effects: shift(edits.effects), texts: shift(edits.texts) };
}

const sanitizeName = (value: string): string =>
  value
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/* ------------------------------------------------------------------ API */

const rangeSchema = z.strictObject({ from: z.number().min(0).max(3600), to: z.number().min(0).max(3600) }).refine((range) => range.to - range.from >= 1, { error: 'Mark at least one second.' });

export const exportPreviewSchema = z.strictObject({ from: z.number().min(0).max(3600), to: z.number().min(0).max(3600), stage: z.enum(EXPORT_STAGES) });
export const exportCreateSchema = z.strictObject({
  from: z.number().min(0).max(3600),
  to: z.number().min(0).max(3600),
  stage: z.enum(EXPORT_STAGES),
  name: z.string().trim().min(2, { error: 'Give the export a name' }).max(100),
  settings: exportSettingsSchema,
});

async function tokensFor(seconds: number): Promise<number> {
  const settings = await getStudioSettings();
  return Math.max(1, Math.ceil(seconds / 60)) * settings.costs.assemblyPerMinute;
}

/** What the markers cover, the price, a name and what to know: shown on the settings page (free). */
export async function previewExport(auth: AuthContext, workspaceId: string, projectId: string, input: z.infer<typeof exportPreviewSchema>) {
  await access(auth, workspaceId, false);
  const { project } = await load(workspaceId, projectId);
  if (!project.musicAssetId) throw AppError.badRequest('Upload the song first.');
  const range = rangeSchema.parse({ from: input.from, to: input.to });
  const shots = await shotsInRange(project, input.stage, range);
  if (!shots.length) throw AppError.badRequest('No scene falls between the markers. Move them over the scenes you want.');
  const seconds = shots.reduce((sum, shot) => sum + shot.length, 0);
  const missing = shots.filter((shot) => !shot.take);
  const warnings: string[] = [];
  if (missing.length === shots.length) throw AppError.badRequest('None of the scenes between the markers has a video yet. Generate at least one first.');
  if (missing.length) warnings.push(`Scene${missing.length === 1 ? '' : 's'} ${missing.map((shot) => shot.position + 1).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no video yet: ${missing.length === 1 ? 'it plays' : 'they play'} as a dark slate with the song carrying on.`);
  const context = await songContext(project.id, { analyse: false }).catch(() => null);
  const songStart = Math.max(0, project.brief.songStart ?? 0);
  const line = context?.lines.find((item) => item.text.trim() && item.start - songStart >= range.from - 0.3 && item.start - songStart < range.to);
  const hook = line ? line.text.trim().split(/\s+/).slice(0, 6).join(' ').replace(/[,.;:!?]+$/, '') : null;
  const [busy] = await sql<{ id: string }[]>`SELECT id FROM mv_clips WHERE project_id = ${projectId} AND status IN ('QUEUED', 'RENDERING') LIMIT 1`;
  return {
    seconds: +seconds.toFixed(2),
    tokens: await tokensFor(seconds),
    suggestedName: sanitizeName(`${project.title} – ${hook ? `“${hook}”` : `${clock(range.from)}–${clock(range.to)}`}`),
    nativeAspect: project.aspect,
    warnings,
    watermarked: (await projectWatermarked(projectId)) && (await watermarkAvailable()),
    busy: busy?.id ?? null,
    lyricsOn: Boolean(context?.lines.length),
    shots: shots.map((shot) => ({ sceneId: shot.sceneId, position: shot.position, from: +(shot.timelineFrom + shot.head).toFixed(2), seconds: +shot.length.toFixed(2), lipSync: shot.lipSync, ready: Boolean(shot.take), camera: shot.edits.camera.length, effects: shot.edits.effects.length, transition: shot.transition })),
  };
}

export async function createExport(auth: AuthContext, workspaceId: string, projectId: string, input: z.infer<typeof exportCreateSchema>) {
  await access(auth, workspaceId, true);
  const { project } = await load(workspaceId, projectId);
  if (!project.musicAssetId) throw AppError.badRequest('Upload the song first.');
  const range = rangeSchema.parse({ from: input.from, to: input.to });
  const name = sanitizeName(input.name);
  if (name.length < 2) throw AppError.badRequest('Give the export a name.');
  const shots = await shotsInRange(project, input.stage, range);
  if (!shots.some((shot) => shot.take)) throw AppError.badRequest('None of the scenes between the markers has a video yet.');
  const [busy] = await sql<{ id: string; status: string; reservationId: string | null }[]>`
    SELECT id, status, reservation_id FROM mv_clips WHERE project_id = ${projectId} AND status IN ('QUEUED', 'RENDERING') LIMIT 1`;
  if (busy) {
    // One left behind by a restart (no worker renders it any more) never blocks a new export: it is closed.
    const { clipRenderLive } = await import('../studio/queue.js');
    if (busy.status === 'QUEUED' || (await clipRenderLive(busy.id))) throw AppError.conflict('An export of this video is already running. Watch it, or stop it, before starting another.');
    await closeOrphan(busy.id, busy.reservationId, workspaceId, 'Interrupted by a restart; replaced by a new export');
  }
  const seconds = shots.reduce((sum, shot) => sum + shot.length, 0);
  const tokens = await tokensFor(seconds);
  const big = EXPORT_SIZES[input.settings.size] >= 1440;
  await assertStorage(auth, Math.round(seconds * (big ? SIZE_ESTIMATE.assembly4kPerSecond : SIZE_ESTIMATE.assemblyPerSecond)), 'the export');
  const { reservation } = await reserveTokens(auth, workspaceId, 'MV_QUICK_CLIP', tokens, { projectId, seconds, scenes: shots.length, range: [range.from, range.to] });
  const watermarked = (await projectWatermarked(projectId)) && (await watermarkAvailable());
  try {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO mv_clips (project_id, workspace_id, created_by_id, name, scene_ids, watermarked, reservation_id, detail, range_from, range_to, settings, source_stage, telemetry)
      VALUES (${projectId}, ${workspaceId}, ${auth.userId}, ${name}, ${shots.map((shot) => shot.sceneId)}::uuid[], ${watermarked}, ${reservation.id}, 'Waiting for a render slot',
        ${range.from}, ${range.to}, ${json(input.settings)}, ${input.stage}, ${json(initialTelemetry(shots.length, input.settings))})
      RETURNING id`;
    const { enqueueClip } = await import('../studio/queue.js');
    await enqueueClip(row!.id);
    const { getClip } = await import('./quickClip.js');
    return getClip(auth, workspaceId, projectId, row!.id);
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  }
}

/** Closes an export no worker is rendering any more (a restart killed it): canceled, its tokens released. */
async function closeOrphan(clipId: string, reservationId: string | null, workspaceId: string, detail: string): Promise<void> {
  const [closed] = await sql<{ id: string }[]>`
    UPDATE mv_clips SET status = 'CANCELED', stage = 'CANCELED', detail = ${detail}, finished_at = now() WHERE id = ${clipId} AND status IN ('QUEUED', 'RENDERING') RETURNING id`;
  if (closed && reservationId) await releaseSystem(reservationId, workspaceId).catch(() => undefined);
}

/** Stop a running export (nothing is charged). */
export async function cancelExport(auth: AuthContext, workspaceId: string, projectId: string, clipId: string) {
  await access(auth, workspaceId, true);
  const [row] = await sql<{ id: string; status: string; reservationId: string | null }[]>`
    UPDATE mv_clips SET cancel_requested = true WHERE id = ${clipId} AND project_id = ${projectId} AND workspace_id = ${workspaceId} RETURNING id, status, reservation_id`;
  if (!row) throw AppError.notFound('Export');
  // Still waiting in the queue: stop it here (the worker skips it).
  if (row.status === 'QUEUED') {
    await sql`UPDATE mv_clips SET status = 'CANCELED', stage = 'CANCELED', detail = 'Stopped before it started', finished_at = now() WHERE id = ${clipId} AND status = 'QUEUED'`;
    if (row.reservationId) await releaseSystem(row.reservationId, workspaceId).catch(() => undefined);
  }
  // "Rendering" with no worker behind it (a restart killed the render): nobody would ever see the stop
  // request, so it stops here, now.
  if (row.status === 'RENDERING') {
    const { clipRenderLive } = await import('../studio/queue.js');
    if (!(await clipRenderLive(clipId))) await closeOrphan(clipId, row.reservationId, workspaceId, 'Stopped');
  }
  const { getClip } = await import('./quickClip.js');
  return getClip(auth, workspaceId, projectId, clipId);
}

/* ------------------------------------------------------------------ telemetry */

export type StepKey = 'queue' | 'fetch' | 'analyse' | 'render' | 'finish';
export interface Telemetry {
  steps: { key: StepKey; label: string; status: 'pending' | 'active' | 'done'; startedAt: string | null; endedAt: string | null; detail: string | null }[];
  fetch: { done: number; total: number; bytes: number };
  render: { seconds: number; total: number; frame: number; frames: number; fps: number | null; speed: number | null; etaSec: number | null };
  output: { width: number; height: number; fps: number; quality: ExportQuality; aspect: ExportAspect; fit: ExportSettings['fit'] } | null;
  startedAt: string | null;
}

const STEP_LABELS: Record<StepKey, string> = {
  queue: 'Waiting for a render slot',
  fetch: 'Fetching the takes',
  analyse: 'Matching light and colour',
  render: 'Rendering picture and sound',
  finish: 'Saving your video',
};

function initialTelemetry(shots: number, settings: ExportSettings): Telemetry {
  const { width, height } = exportFrame(settings);
  return {
    steps: (Object.keys(STEP_LABELS) as StepKey[]).map((key) => ({ key, label: STEP_LABELS[key], status: key === 'queue' ? 'active' : 'pending', startedAt: key === 'queue' ? new Date().toISOString() : null, endedAt: null, detail: null })),
    fetch: { done: 0, total: shots, bytes: 0 },
    render: { seconds: 0, total: 0, frame: 0, frames: 0, fps: null, speed: null, etaSec: null },
    output: { width, height, fps: settings.fps, quality: settings.quality, aspect: settings.aspect, fit: settings.fit },
    startedAt: null,
  };
}

class Stopped extends Error {}

/* ------------------------------------------------------------------ the job */

/** Average luma (0–255) and saturation of a stretch of a clip, from a few small frames. */
async function measure(file: string, from: number, length: number): Promise<{ y: number; sat: number } | null> {
  try {
    const log = await ffmpegLog(['-ss', from.toFixed(3), '-t', Math.max(0.5, Math.min(length, 6)).toFixed(3), '-i', file, '-vf', 'fps=2,scale=240:-2,signalstats,metadata=print', '-an', '-f', 'null', '-']);
    const pick = (name: string): number[] => [...log.matchAll(new RegExp(`lavfi\\.signalstats\\.${name}=([0-9.]+)`, 'g'))].map((match) => Number(match[1]));
    const ys = pick('YAVG');
    const sats = pick('SATAVG');
    if (!ys.length) return null;
    return { y: ys.reduce((sum, value) => sum + value, 0) / ys.length, sat: sats.length ? sats.reduce((sum, value) => sum + value, 0) / sats.length : 0 };
  } catch {
    return null;
  }
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

async function pool<T>(count: number, limit: number, work: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, count) }, async () => {
      while (next < count) {
        const index = next;
        next += 1;
        results[index] = await work(index);
      }
    }),
  );
  return results;
}

/** The picture reframed for the export's screen (labels local to this shot). */
function reframe(fit: ExportSettings['fit'], focus: ExportSettings['focus'], frame: { width: number; height: number }, input: string, output: string, tag: string): string[] {
  const { width: W, height: H } = frame;
  if (fit === 'black') return [`${input}scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1${output}`];
  if (fit === 'blur') {
    const w = Math.max(2, Math.round(W / 8) * 2);
    const h = Math.max(2, Math.round(H / 8) * 2);
    return [
      `${input}split=2[${tag}a][${tag}b]`,
      // The fill: the same picture, small, cropped to the screen, softened and a touch darker (fast: blurred at quarter size).
      `[${tag}a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},gblur=sigma=6,eq=brightness=-0.07:saturation=1.1,scale=${W}:${H}:flags=bicubic[${tag}bg]`,
      `[${tag}b]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[${tag}fg]`,
      `[${tag}bg][${tag}fg]overlay=(W-w)/2:(H-h)/2,setsar=1${output}`,
    ];
  }
  return [`${input}scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:x='(iw-ow)*${focus.x.toFixed(3)}':y='(ih-oh)*${focus.y.toFixed(3)}',setsar=1${output}`];
}

/**
 * `dryRun` (diagnostics, scripts only): renders an existing export again on this machine, reading the
 * project as it is but writing nothing (no status, no tokens, no upload); the file stays in `workDir`,
 * which is returned, and a failure is thrown with ffmpeg's own words.
 */
export async function runRangeExport(clipId: string, options: { dryRun?: boolean } = {}): Promise<string | void> {
  const dry = options.dryRun === true;
  const [clip] = await withSqlRetry(() =>
    sql<{ id: string; projectId: string; workspaceId: string; name: string; status: string; reservationId: string | null; rangeFrom: string | number; rangeTo: string | number; settings: unknown; sourceStage: string | null; telemetry: Telemetry; watermarked: boolean; cancelRequested: boolean }[]>`
      SELECT id, project_id, workspace_id, name, status, reservation_id, range_from, range_to, settings, source_stage, telemetry, watermarked, cancel_requested FROM mv_clips WHERE id = ${clipId}`,
  );
  if (!clip || (!dry && clip.status !== 'QUEUED')) return;
  if (!dry && clip.cancelRequested) {
    await sql`UPDATE mv_clips SET status = 'CANCELED', stage = 'CANCELED', detail = 'Stopped before it started', finished_at = now() WHERE id = ${clipId}`;
    if (clip.reservationId) await releaseSystem(clip.reservationId, clip.workspaceId).catch(() => undefined);
    return;
  }
  const settings = exportSettingsSchema.parse(clip.settings);
  const stage = (EXPORT_STAGES as readonly string[]).includes(clip.sourceStage ?? '') ? (clip.sourceStage as ExportStage) : 'STORYBOARD';
  const range = { from: Number(clip.rangeFrom), to: Number(clip.rangeTo) };
  const workDir = await mkdtemp(join(tmpdir(), `export-${clipId.slice(0, 8)}-`));
  const telemetry: Telemetry = { ...initialTelemetry(clip.telemetry?.fetch?.total ?? 0, settings), ...(clip.telemetry ?? {}) };
  telemetry.startedAt = new Date().toISOString();
  const steps: string[] = [];
  const warnings: string[] = [];
  const abort = new AbortController();
  let lastWrite = 0;
  /** The render's filter graph, kept for the failure report. */
  let lastGraph = '';

  const write = async (patch: Record<string, unknown> = {}, force = false): Promise<void> => {
    if (dry) return;
    const now = Date.now();
    if (!force && now - lastWrite < 600 && !Object.keys(patch).length) return;
    lastWrite = now;
    await withSqlRetry(() => sql`UPDATE mv_clips SET ${sql({ ...patch, telemetry: json(telemetry) } as unknown as Record<string, never>)} WHERE id = ${clipId}`).catch(() => undefined);
  };
  const step = async (key: StepKey, progress: number, detail: string): Promise<void> => {
    if (abort.signal.aborted) throw new Stopped();
    const at = new Date().toISOString();
    for (const item of telemetry.steps) {
      if (item.status === 'active' && item.key !== key) {
        item.status = 'done';
        item.endedAt = at;
      }
      if (item.key === key) {
        item.status = 'active';
        item.startedAt ??= at;
        item.detail = detail;
      }
    }
    await write({ stage: key.toUpperCase(), progress, detail, status: 'RENDERING' }, true);
    if (!dry && clip.reservationId) await touchReservation(clip.reservationId).catch(() => undefined);
    if (dry) logger.info({ step: key, detail }, 'dry-run export');
  };
  const setDetail = (key: StepKey, detail: string): void => {
    const item = telemetry.steps.find((entry) => entry.key === key);
    if (item) item.detail = detail;
  };
  // Stop button: checked every 1.5 s; aborts whatever runs (downloads finish, ffmpeg is killed).
  const watcher = setInterval(() => {
    if (dry) return;
    void sql<{ cancelRequested: boolean }[]>`SELECT cancel_requested FROM mv_clips WHERE id = ${clipId}`
      .then(([row]) => {
        if (row?.cancelRequested) abort.abort();
      })
      .catch(() => undefined);
  }, 1500);

  try {
    const [project] = await sql<ProjectRow[]>`SELECT * FROM studio_projects WHERE id = ${clip.projectId}`;
    if (!project) throw new Error('The music video was deleted.');
    const finish: Finish = { ...DEFAULT_FINISH, ...project.finish };
    const studio = await getStudioSettings();
    const { width, height } = exportFrame(settings);
    const FPS = settings.fps;
    const frame = { width, height, fps: FPS };
    const shots = await shotsInRange(project, stage, range);
    if (!shots.some((shot) => shot.take)) throw AppError.badRequest('None of the scenes between the markers has a video any more.');
    const songStart = Math.max(0, project.brief.songStart ?? 0);
    const [song] = project.musicAssetId ? await sql<{ key: string; id: string }[]>`SELECT key, id FROM studio_assets WHERE id = ${project.musicAssetId} AND status = 'READY'` : [];
    if (!song) throw AppError.badRequest('The song is missing. Upload it again.');
    const [mv] = await sql<{ subtitles: boolean; lyricStyle: string | null; lyricLook: unknown; lyricPlace: unknown; genre: string | null; mood: string | null; vision: string | null; titles: unknown; artistName: string; audioAnalysis: Record<string, { bpm?: number | null }> | null }[]>`
      SELECT subtitles, lyric_style, lyric_look, lyric_place, genre, mood, vision, titles, artist_name, audio_analysis FROM mv_projects WHERE project_id = ${project.id}`;
    const bpm = mv?.audioAnalysis?.[song.id]?.bpm ?? null;
    const missing = shots.filter((shot) => !shot.take);
    if (missing.length) warnings.push(`Scene${missing.length === 1 ? '' : 's'} ${missing.map((shot) => shot.position + 1).join(', ')}: no video yet, shown as a dark slate.`);

    /* FETCH ------------------------------------------------------------ */
    await step('fetch', 4, `Fetching ${shots.filter((shot) => shot.take).length} take${shots.length === 1 ? '' : 's'}`);
    const files: (string | null)[] = new Array(shots.length).fill(null);
    /** Each shot's overlay takes (null: texts only, or not downloaded). */
    const overlayFiles: (string | null)[][] = shots.map((shot) => shot.overlays.map(() => null));
    const available: number[] = new Array(shots.length).fill(9999);
    const songFile = join(workDir, 'song');
    const songDownload = downloadToFile(song.key, songFile);
    await pool(shots.length, 4, async (index) => {
      const shot = shots[index]!;
      if (!shot.take) return;
      if (abort.signal.aborted) throw new Stopped();
      const file = join(workDir, `take-${index}.mp4`);
      await downloadToFile(shot.take.key, file);
      for (const [k, clip] of shot.overlays.entries()) {
        if (!overlayHasPicture(clip)) continue;
        const overlayFile = join(workDir, `overlay-${index}-${k}.mp4`);
        await downloadToFile(clip.takeKey!, overlayFile);
        overlayFiles[index]![k] = overlayFile;
      }
      const edits = fromHead(shot.edits, shot.head);
      const media = await probe(file);
      files[index] = file;
      available[index] = Math.max(0, media.durationSec - edits.trimIn) / edits.speed;
      telemetry.fetch.done += 1;
      telemetry.fetch.bytes += (await stat(file)).size;
      setDetail('fetch', `${telemetry.fetch.done} of ${telemetry.fetch.total} takes`);
      await write({ progress: 4 + Math.round((telemetry.fetch.done / Math.max(1, telemetry.fetch.total)) * 14) });
    });
    await songDownload;

    /* ANALYSE: light and colour matched across the shots ------------------- */
    await step('analyse', 19, 'Measuring each shot');
    // A slate never blends (hard cuts either side of a scene with no video).
    const transitions = shots.map((shot, index) => (index < shots.length - 1 && shots[index + 1]!.take && shot.take ? shot.transition : ('cut' as Transition)));
    const plan = planCuts({ lengths: shots.map((shot) => shot.length), transitions, available, lipSync: shots.map((shot) => shot.lipSync), bpm, fps: FPS });
    for (const note of plan.notes) steps.push(`Transition ${note}.`);
    const measured = await Promise.all(shots.map((shot, index) => (files[index] ? measure(files[index]!, fromHead(shot.edits, shot.head).trimIn, shot.length) : Promise.resolve(null))));
    const known = measured.filter((value): value is { y: number; sat: number } => value !== null);
    const targetY = known.length ? median(known.map((value) => value.y)) : 0;
    const targetSat = known.length ? median(known.map((value) => value.sat)) : 0;
    const lighting = measured.map((value) => {
      if (!value || known.length < 2) return { brightness: 0, saturation: 1 };
      return { brightness: Math.max(-0.07, Math.min(0.07, (targetY - value.y) / 219)), saturation: value.sat > 1 ? Math.max(0.85, Math.min(1.2, targetSat / value.sat)) : 1 };
    });
    if (lighting.some((item) => Math.abs(item.brightness) > 0.005 || Math.abs(item.saturation - 1) > 0.02)) steps.push('Light and colour matched across the shots.');

    /* RENDER: each shot on its own, then the shots joined ------------------
     * One ffmpeg run with every take (and every overlay take) decoding at once, each with its own effects,
     * ran the server out of memory on long exports (killed even when retried with fewer threads). Each
     * shot is now rendered to its own file (its take, its overlays, its effects, camera moves and texts:
     * only its own inputs in memory), then one light pass joins them with the transitions, lyrics, titles,
     * finish and sound. */
    await step('render', 22, 'Building the render');
    const total = plan.startFrames[shots.length]! / FPS;
    /** Each shot's own render: its inputs, its graph (inputs numbered from 0), its output label and frames. */
    const segments: { inputs: string[]; graph: string[]; out: string; frames: number }[] = [];
    const labels: string[] = [];
    let cameraMoves = 0;
    for (const [index, shot] of shots.entries()) {
      const frames = segmentFrames(plan, index);
      const length = frames / FPS;
      const out = `[v${index}]`;
      const inputs: string[] = [];
      const graph: string[] = [];
      let inputIndex = 0;
      if (!shot.take || !files[index]) {
        // A dark slate where a scene has no video yet (the song carries on).
        const font = filterPath(join(FONTS_DIR, 'Montserrat-400.ttf'));
        graph.push(
          `color=c=0x0b0c10:s=${width}x${height}:r=${FPS}:d=${length.toFixed(4)},` +
            `drawtext=fontfile=${font}:text='Scene ${shot.position + 1} · not filmed yet':fontcolor=white@0.55:fontsize=${Math.round(height / 28)}:x=(w-text_w)/2:y=(h-text_h)/2,` +
            `trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p,setsar=1${out}`,
        );
        labels.push(out);
        segments.push({ inputs, graph, out, frames });
        continue;
      }
      const edits = fromHead(shot.edits, shot.head);
      const hold = Math.max(0, length - available[index]! + 0.05);
      const cameraFile = join(workDir, `camera-${index}.cmd`);
      // Camera moves on the scene's own clock: minus what the marker cut off, plus its lead-in handle.
      const pieces = clipFilters(edits, { width, height, fps: FPS, length }, { file: cameraFile, filterPath: filterPath(cameraFile), tag: `cam${index}`, offset: plan.head[index]! / FPS - shot.head });
      if (pieces.camera) {
        await writeFile(cameraFile, pieces.camera.commands, 'utf8');
        cameraMoves += edits.camera.length;
      }
      const textFile = join(workDir, `texts-${index}.ass`);
      const texts = (await writeTextOverlays(edits, textFile, { width, height, length: shot.length })) && (await canBurnSubtitles(textFile).catch(() => false));
      // Only what is used is decoded: seek to the trim-in, read just the seconds needed (plus a margin).
      inputs.push(...pieces.input, '-t', (length * edits.speed + 0.6).toFixed(3), '-i', files[index]!);
      const source = `[${inputIndex}:v]`;
      inputIndex += 1;
      // Scenes / text cards shown over this one: their takes as extra inputs.
      const overlayLabels = shot.overlays.map((clip, k) => {
        const overlayFile = overlayFiles[index]![k];
        if (!overlayFile) return null;
        inputs.push(...overlayInput(clip, overlayFile, shot.sceneLength));
        inputIndex += 1;
        return `[${inputIndex - 1}:v]`;
      });
      const layered = shot.overlays.length > 0;
      const fix = lighting[index]!;
      const early = pieces.early.length ? `${source}${pieces.early.join(',')}[e${index}]` : null;
      if (early) graph.push(early);
      graph.push(...reframe(settings.fit, settings.focus, frame, early ? `[e${index}]` : source, `[r${index}]`, `f${index}`));
      graph.push(
        `[r${index}]` +
          [
            `fps=${FPS}`,
            ...(hold > 0 ? [`tpad=stop_mode=clone:stop_duration=${hold.toFixed(3)}`] : []),
            `trim=end_frame=${frames}`,
            'setpts=PTS-STARTPTS',
            ...pieces.late,
            ...cinematicSides(plan, transitions, index, frame),
            // With overlays the words go on after them (an overlay's blur must never smear its own words).
            ...(texts && !layered ? [subtitlesFilter(textFile)] : []),
            ...(fix.brightness !== 0 || fix.saturation !== 1 ? [`eq=brightness=${fix.brightness.toFixed(3)}:saturation=${fix.saturation.toFixed(3)}`] : []),
            'format=yuv420p',
            'setsar=1',
          ].join(',') +
          (layered ? `[p${index}]` : out),
      );
      // The overlays on top, on the scene's own clock (the chain starts at the lead-in, minus what the marker cut).
      if (layered) {
        graph.push(...overlayGraph(`[p${index}]`, texts ? `[c${index}]` : out, shot.overlays, overlayLabels, frame, shot.sceneLength, plan.head[index]! / FPS - shot.head, `s${index}`));
        // The scene's texts and the overlays' words, sharp on top of everything.
        if (texts) graph.push(`[c${index}]${subtitlesFilter(textFile)},format=yuv420p,setsar=1${out}`);
      }
      labels.push(out);
      segments.push({ inputs, graph, out, frames });
    }
    // The join pass: each shot's finished file is one input, under the label the join expects.
    const segmentFile = (index: number): string => join(workDir, `segment-${index}.mp4`);
    const inputs: string[] = [];
    const graph: string[] = [];
    segments.forEach((_, index) => {
      inputs.push('-i', segmentFile(index));
      graph.push(`[${index}:v]setpts=PTS-STARTPTS[v${index}]`);
    });
    let inputIndex = segments.length;
    const joined = joinGraph(plan, transitions, labels, frame, 'j');
    graph.push(...joined.graph);
    if (transitions.some((id) => id !== 'cut')) steps.push(`${transitions.filter((id) => id !== 'cut').length} transition(s), each centred on its cut so it peaks on the beat.`);
    if (cameraMoves) steps.push(`${cameraMoves} camera move${cameraMoves === 1 ? '' : 's'} rendered, timed to the song.`);

    // Lyrics: the video's lines, moved onto the export, in each scene's look and dragged position.
    let lyricFilter = '';
    if (settings.lyrics && mv?.subtitles) {
      const { videoLyrics, lyricVideoLook } = await import('./lyricVideo.js');
      const [{ lines }, videoLookOf] = await Promise.all([videoLyrics(project.id), lyricVideoLook(project.id).catch(() => null)]);
      const director = directorLook({ genre: mv.genre, mood: mv.mood, vision: mv.vision }, videoLookOf);
      const video = projectLook(mv, director);
      const starts = plan.startFrames.map((value) => value / FPS);
      const toExport = (songTime: number): { at: number; shot: RangeShot } | null => {
        const index = shots.findIndex((shot) => songTime >= shot.songFrom - 0.001 && songTime < shot.songFrom + shot.length);
        return index < 0 ? null : { at: starts[index]! + (songTime - shots[index]!.songFrom), shot: shots[index]! };
      };
      const cues: LyricCue[] = lines.flatMap((line) => {
        const songTime = line.start - songStart;
        // A line already being sung when the export starts shows from its first frame.
        const place = toExport(songTime) ?? (songTime < shots[0]!.songFrom && line.end - songStart > shots[0]!.songFrom + 0.3 ? { at: 0, shot: shots[0]! } : null);
        if (!place || place.at >= total - 0.2 || place.shot.subtitles === false) return [];
        const shift = place.at - songTime;
        const end = Math.min(total, place.at + Math.max(0.6, line.end - Math.max(line.start, songStart + place.shot.songFrom)));
        const words = line.words ? line.words.map(([s, e]) => ({ s: s - songStart + shift, e: e - songStart + shift })) : null;
        return [{ begin: place.at, end, text: line.text, look: sceneLook(place.shot, video, director), words, place: parsePlace(place.shot.lyricPlace) ?? parsePlace(mv.lyricPlace) }];
      });
      const assFile = join(workDir, 'lyrics.ass');
      if (cues.length) {
        await writeFile(assFile, lyricsAss(cues, { width, height }), 'utf8');
        if (await canBurnSubtitles(assFile).catch(() => false)) {
          lyricFilter = subtitlesFilter(assFile);
          steps.push(`${cues.length} lyric line${cues.length === 1 ? '' : 's'} burned in, word-timed to the vocal.`);
        }
      }
    }

    // Titles: the intro wherever it overlaps the range, exactly where it sits (cut at the markers: one already
    // playing at In shows from the first frame, one still playing at Out is cut there).
    let titleFilter = '';
    const titles = settings.titles && mv?.titles ? parseTitles(mv.titles, mv.artistName, project.title) : null;
    if (titles?.enabled && titles.intro && titles.intro.at !== 'start') {
      // Timeline starts of every scene in the sequence (storyboard places; overlays are not in it), then the intro's own start on that timeline.
      let at = 0;
      const timelineStarts = (await readScenes(project.id)).filter((row) => !overlayOf(row.edits)).map((row) => {
        const start = at;
        at += Number(row.durationSec);
        return { id: row.id, start };
      });
      const intro = titles.intro;
      let introAt = 0.8;
      if (intro.at === 'after-scene' && intro.sceneId) {
        const index = timelineStarts.findIndex((scene) => scene.id === intro.sceneId);
        if (index >= 0 && timelineStarts[index + 1]) introAt = timelineStarts[index + 1]!.start + 0.25;
      } else if (intro.at === 'in-scene' && intro.sceneId) {
        const scene = timelineStarts.find((item) => item.id === intro.sceneId);
        if (scene) introAt = scene.start + (intro.offset ?? 0);
      }
      const length = introSeconds(titles);
      if (length > 0 && introAt < range.to - 0.3 && introAt + length > range.from + 0.3) {
        const overlay = join(workDir, 'titles.ass');
        const local = introAt - range.from;
        // Only the intro (no end credit / rights on an excerpt), placed where it plays in the export.
        const only = { ...titles, intro: { ...intro, at: 'in-scene' as const, sceneId: 'export', offset: local }, director: '', rights: '', writeUps: [] };
        if ((await writeOverlayAss(only, overlay, { width, height, total, scenes: [{ id: 'export', start: 0 }], exact: true })) && (await canBurnSubtitles(overlay).catch(() => false))) {
          titleFilter = subtitlesFilter(overlay);
          steps.push(local < 0 ? 'The intro, already playing at the start marker, carries on from the first frame.' : 'The intro plays where it sits in the video.');
        }
      }
    } else if (titles?.enabled && !titles.intro && titles.placement === 'over-intro') {
      // No designed intro: the credit cards over the first shots, as the full video draws them (cut at the markers).
      const credits = join(workDir, 'credits.ass');
      if ((await writeCreditsAss(titles, credits, { width, height, total, shift: range.from })) && (await canBurnSubtitles(credits).catch(() => false))) {
        titleFilter = subtitlesFilter(credits);
        steps.push('The opening credits play over the first shots, as in the video.');
      }
    }
    const overlaid = shots.reduce((sum, shot) => sum + shot.overlays.length, 0);
    if (overlaid) steps.push(`${overlaid} overlay piece${overlaid === 1 ? '' : 's'} layered over ${shots.filter((shot) => shot.overlays.length).length} shot${shots.filter((shot) => shot.overlays.length).length === 1 ? '' : 's'}.`);
    const effectCount = shots.reduce((sum, shot) => sum + shot.edits.effects.length, 0);
    if (effectCount) steps.push(`${effectCount} effect${effectCount === 1 ? '' : 's'} rendered on the shots.`);

    const fadeIn = settings.fadeIn ? Math.min(0.4, total / 6) : 0;
    const fadeOut = settings.fadeOut ? Math.min(0.8, total / 5) : 0;
    const finishing = [
      LOOKS[finish.look] ?? LOOKS.natural,
      'unsharp=5:5:0.35:5:5:0',
      ...(finish.grain > 0 ? [`noise=c0s=${Math.min(finish.grain, 10)}:c0f=t+u`] : []),
      'vignette=angle=PI/5:mode=backward',
      ...(lyricFilter ? [lyricFilter] : []),
      ...(titleFilter ? [titleFilter] : []),
      ...(fadeIn ? [`fade=t=in:st=0:d=${fadeIn.toFixed(3)}`] : []),
      ...(fadeOut ? [`fade=t=out:st=${(total - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`] : []),
      'format=yuv420p',
    ];
    graph.push(`${joined.out}${finishing.join(',')}[graded]`);
    let videoOut = '[graded]';

    // Marked from the very top: the opening on black plays first, as in the video (story cards, the
    // intro when it plays before the film, or the credit cards on black), with silence under it.
    let opening = 0;
    if (titles?.enabled && range.from <= 0.05) {
      const openingAss = join(workDir, 'opening.ass');
      const seconds = await writeOpeningAss(titles, openingAss, { width, height });
      if (seconds > 0 && (await canBurnSubtitles(openingAss).catch(() => false))) {
        graph.push(`color=c=black:s=${width}x${height}:r=${FPS}:d=${seconds.toFixed(3)},${subtitlesFilter(openingAss)},format=yuv420p,setsar=1,settb=1/${FPS}[opening]`);
        graph.push(`${videoOut}settb=1/${FPS}[film];[opening][film]concat=n=2:v=1:a=0[withopening]`);
        videoOut = '[withopening]';
        opening = seconds;
        steps.push(`The opening on black (${seconds.toFixed(1)} s) plays first, then the song, as in the video.`);
      }
    }

    // Sound: each shot's piece of the song (contiguous pieces play as one run, no seams), the desk, loudness.
    const audioIndex = inputIndex;
    inputs.push('-ss', songStart.toFixed(3), '-i', songFile);
    if (clip.watermarked && (await watermarkAvailable())) {
      inputs.push('-loop', '1', '-i', WATERMARK_FILE);
      const mark = watermarkFilters(videoOut, audioIndex + 1, { width, height });
      graph.push(...mark.graph);
      videoOut = mark.label;
      steps.push('Watermarked.');
    }
    const lengths = plan.sceneFrames.map((frames) => frames / FPS);
    const runs: { from: number; length: number }[] = [];
    shots.forEach((shot, index) => {
      const previous = runs.at(-1);
      if (previous && Math.abs(previous.from + previous.length - shot.songFrom) < 0.02) previous.length += lengths[index]!;
      else runs.push({ from: shot.songFrom, length: lengths[index]! });
    });
    const edge = 0.012;
    graph.push(`[${audioIndex}:a]aresample=48000,asplit=${runs.length}${runs.map((_, index) => `[sp${index}]`).join('')}`);
    runs.forEach((run, index) => {
      graph.push(
        `[sp${index}]atrim=start=${run.from.toFixed(3)}:duration=${run.length.toFixed(3)},asetpts=PTS-STARTPTS,apad=whole_dur=${run.length.toFixed(3)},` +
          `afade=t=in:d=${edge},afade=t=out:st=${Math.max(0, run.length - edge).toFixed(3)}:d=${edge}[run${index}]`,
      );
    });
    const desk = masterAudioFilters(finish.audio);
    graph.push(
      `${runs.map((_, index) => `[run${index}]`).join('')}concat=n=${runs.length}:v=0:a=1,atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS,` +
        `${desk.length ? `${desk.join(',')},` : ''}loudnorm=I=${settings.loudness}:TP=-1:LRA=11,aresample=48000` +
        `${fadeIn ? `,afade=t=in:d=${Math.min(0.25, fadeIn).toFixed(3)}` : ''}${fadeOut ? `,afade=t=out:st=${(total - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}` : ''}${opening ? '[afilm]' : '[aout]'}`,
    );
    if (opening) graph.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${opening.toFixed(3)}[asilence];[asilence][afilm]concat=n=2:v=0:a=1[aout]`);
    // The file's length: the opening (if any), then the marked stretch.
    const length = total + opening;
    if (runs.length > 1) steps.push(`${runs.length} song pieces joined without seams (lip-synced shots keep their words).`);
    steps.push(`Mastered to ${settings.loudness} LUFS, −1 dBTP${desk.length ? ', through the project desk' : ''}.`);

    const quality = EXPORT_QUALITY[settings.quality];
    const pixels = width * height;
    // A cap that keeps the file postable (grain and motion otherwise push the bitrate far past what feeds re-encode to).
    const cap = Math.round((pixels / (1920 * 1080)) * (settings.quality === 'high' ? 20 : settings.quality === 'balanced' ? 14 : 8));
    const output = join(workDir, 'export.mp4');
    const frames = plan.startFrames[shots.length]! + Math.round(opening * FPS);
    /** Every input decodes with a capped thread count (a decoder per input otherwise takes a thread per core, each holding frames). */
    const capDecoders = (list: string[], threads: number): string[] => list.flatMap((arg) => (arg === '-i' ? ['-threads', String(threads), '-i'] : [arg]));
    let memoryWarned = false;
    const memoryWarning = (): void => {
      if (memoryWarned) return;
      memoryWarned = true;
      warnings.push('The server ran short of memory during the render: part of it was rendered again with fewer threads (slower, same picture).');
    };

    // 1. Each shot, one at a time (24 → 60 %).
    const segmentTotal = segments.reduce((sum, segment) => sum + segment.frames, 0);
    let segmentDone = 0;
    const segmentsStarted = Date.now();
    for (const [index, segment] of segments.entries()) {
      if (abort.signal.aborted) throw new Stopped();
      setDetail('render', `shot ${index + 1} of ${segments.length} · ${width}×${height} · ${FPS} fps`);
      await write({ progress: 24 + Math.round((segmentDone / Math.max(1, segmentTotal)) * 36), detail: `Rendering shot ${index + 1} of ${segments.length}` }, true);
      lastGraph = segment.graph.join(';\n');
      if (dry) await writeFile(join(workDir, `segment-${index}.txt`), lastGraph, 'utf8');
      const segmentArgs = (lean: boolean): string[] => [
        ...capDecoders(segment.inputs, lean ? 1 : 2),
        ...(lean ? ['-filter_complex_threads', '1'] : []),
        '-filter_complex', segment.graph.join(';'),
        '-map', segment.out, '-an', '-r', String(FPS),
        // Near-lossless in-between file: the join pass makes the real encode.
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '11', '-pix_fmt', 'yuv420p', '-threads', lean ? '2' : '0',
        segmentFile(index),
      ];
      const before = segmentDone;
      const run = (lean: boolean): Promise<string> => ffmpeg(segmentArgs(lean), {
        signal: abort.signal,
        onStats: (stats) => {
          const frame = Math.min(segmentTotal, before + (stats.frame ?? Math.round(stats.seconds * FPS)));
          const elapsed = (Date.now() - segmentsStarted) / 1000;
          const fps = elapsed > 0 ? frame / elapsed : null;
          telemetry.render = { seconds: +(frame / FPS).toFixed(2), total: +(segmentTotal / FPS).toFixed(3), frame, frames: segmentTotal, fps: fps === null ? null : +fps.toFixed(2), speed: fps === null ? null : +(fps / FPS).toFixed(2), etaSec: fps ? Math.round((segmentTotal - frame) / fps) : null };
          void write({ progress: 24 + Math.round((frame / Math.max(1, segmentTotal)) * 36), detail: `Shot ${index + 1} of ${segments.length} rendering` });
        },
      });
      try {
        await run(false);
      } catch (error) {
        if (dry || abort.signal.aborted || !(error instanceof FfmpegError) || !error.killedBy) throw error;
        logger.warn({ clipId, shot: index, signal: error.killedBy }, 'export shot render killed by the system: retrying with fewer threads');
        memoryWarning();
        setDetail('render', `shot ${index + 1} of ${segments.length} · again, with less memory`);
        await run(true);
      }
      segmentDone += segment.frames;
    }

    // 2. The join: transitions, lyrics, titles, finish and sound over the finished shots (60 → 95 %).
    telemetry.render = { seconds: 0, total: +length.toFixed(3), frame: 0, frames, fps: null, speed: null, etaSec: null };
    setDetail('render', `joining ${segments.length} shot${segments.length === 1 ? '' : 's'} · ${width}×${height} · ${FPS} fps · ${quality.label.toLowerCase()}`);
    await write({ progress: 60, detail: `Joining the shots: ${Math.round(length)} s at ${width}×${height}` }, true);
    const renderStarted = Date.now();
    lastGraph = graph.join(';\n');
    const joinArgs = (decoders: number, encoders: string): string[] => [
        ...capDecoders(inputs, decoders),
        '-filter_complex', graph.join(';'),
        '-map', videoOut, '-map', '[aout]',
        '-t', length.toFixed(3), '-r', String(FPS),
        '-c:v', 'libx264', '-preset', quality.preset, '-crf', String(quality.crf), '-maxrate', `${Math.max(2, cap)}M`, '-bufsize', `${Math.max(4, cap * 2)}M`,
        '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-threads', encoders,
        '-c:a', 'aac', '-b:a', quality.audio, '-movflags', '+faststart', output,
    ];
    const args = joinArgs(1, '0');
    // A dry run keeps the graph and the exact command beside the takes (to replay it on another ffmpeg build).
    if (dry) await Promise.all([writeFile(join(workDir, 'graph.txt'), lastGraph, 'utf8'), writeFile(join(workDir, 'args.json'), JSON.stringify(args), 'utf8')]);
    // Killed from outside (the server ran short of memory: a build or another render at the same time):
    // one more go with few threads, which needs a fraction of the memory, before the export fails.
    const lean = ['-filter_complex_threads', '1', ...joinArgs(1, '2')];
    const encode = (list: string[]): Promise<string> => ffmpeg(
      list,
      {
        signal: abort.signal,
        onStats: (stats) => {
          const done = Math.min(length, stats.seconds);
          const elapsed = (Date.now() - renderStarted) / 1000;
          const speed = stats.speed ?? (elapsed > 0 ? done / elapsed : null);
          telemetry.render = {
            seconds: +done.toFixed(2),
            total: +length.toFixed(3),
            frame: stats.frame ?? Math.round(done * FPS),
            frames,
            fps: stats.fps,
            speed: speed === null ? null : +speed.toFixed(2),
            etaSec: speed && speed > 0 ? Math.max(0, Math.round((length - done) / speed)) : null,
          };
          void write({ progress: Math.min(95, 60 + Math.round((done / length) * 35)), detail: `${Math.round(done)} of ${Math.round(length)} s joined` });
        },
      },
    );
    try {
      await encode(args);
    } catch (error) {
      if (dry || abort.signal.aborted || !(error instanceof FfmpegError) || !error.killedBy) throw error;
      logger.warn({ clipId, signal: error.killedBy }, 'export render killed by the system: retrying with fewer threads');
      memoryWarning();
      setDetail('render', `joining · ${width}×${height} · ${FPS} fps · ${quality.label.toLowerCase()} · again, with less memory`);
      await write({ progress: 60, detail: 'Joining again with less memory' }, true);
      await encode(lean);
    }

    if (dry) {
      logger.info({ output, ms: Date.now() - renderStarted, graph: graph.length }, 'dry-run export rendered');
      return workDir;
    }

    /* FINISH ------------------------------------------------------------ */
    await step('finish', 96, 'Saving your video');
    const thumb = join(workDir, 'export.jpg');
    await thumbnail(output, thumb, opening + Math.min(1.5, total / 3));
    const outputKey = `${keys.studio(project.workspaceId, project.id)}/clips/${clipId}.mp4`;
    const thumbKey = `${keys.studio(project.workspaceId, project.id)}/clips/${clipId}.jpg`;
    await Promise.all([uploadFile(outputKey, output, 'video/mp4'), uploadFile(thumbKey, thumb, 'image/jpeg')]);
    const size = (await stat(output)).size;
    const charge = Math.max(1, Math.ceil(total / 60)) * studio.costs.assemblyPerMinute;
    let charged = 0;
    if (clip.reservationId) {
      const settled = await settleSystem(clip.reservationId, clip.workspaceId, charge, `Music video · ${project.title.slice(0, 50)}: export “${clip.name.slice(0, 50)}”, ${clock(range.from)}–${clock(range.to)}, ${width}×${height}, ${Math.round(total)} s`);
      charged = settled.actual ?? charge;
    }
    const at = new Date().toISOString();
    for (const item of telemetry.steps) {
      if (item.status !== 'done') {
        item.status = 'done';
        item.startedAt ??= at;
        item.endedAt = at;
      }
    }
    await write(
      {
        status: 'READY',
        stage: 'DONE',
        progress: 100,
        detail: `${Math.round(length)} s · ${width}×${height} ready`,
        outputKey,
        thumbKey,
        durationSec: +length.toFixed(3),
        sizeBytes: size,
        tokensCharged: charged,
        report: json({ steps, warnings, renderSeconds: Math.round((Date.now() - renderStarted) / 1000) }),
        finishedAt: new Date(),
        error: null,
      },
      true,
    );
    logger.info({ clipId, projectId: project.id, seconds: total, bytes: size, width, height, ms: Date.now() - renderStarted }, 'range export rendered');
  } catch (error) {
    if (dry) throw error;
    const stopped = error instanceof Stopped || abort.signal.aborted;
    if (!stopped) {
      logger.error({ err: error, clipId }, 'range export failed');
      // The super admins get the whole story: error chain + trace, ffmpeg's own words, the job.
      const at = telemetry.steps.find((item) => item.status === 'active');
      void reportError({
        area: 'Music video export',
        title: `“${clip.name}” failed${at ? ` while ${at.label.toLowerCase()}` : ''}`,
        error,
        context: { clipId, projectId: clip.projectId, workspaceId: clip.workspaceId, stage: clip.sourceStage, range, settings: clip.settings, step: at?.key ?? null, steps: telemetry.steps.map((item) => `${item.key}: ${item.status}${item.detail ? ` (${item.detail})` : ''}`), fetch: telemetry.fetch, render: telemetry.render, notes: steps, graph: lastGraph.slice(0, 12000) },
        url: `${env.WEB_APP_URL}/dashboard/music-video/${clip.projectId}`,
      });
    }
    if (clip.reservationId) await releaseSystem(clip.reservationId, clip.workspaceId).catch(() => undefined);
    const message = stopped ? 'Export stopped. Nothing was charged.' : error instanceof AppError ? error.message : 'The export could not be rendered. Nothing was charged; try again.';
    // What went wrong, kept on the row for the super admins (the person sees the plain message).
    const failure = stopped ? null : describeError(error);
    await write(
      {
        status: stopped ? 'CANCELED' : 'FAILED',
        stage: stopped ? 'CANCELED' : 'FAILED',
        error: message.slice(0, 1000),
        detail: message.slice(0, 300),
        finishedAt: new Date(),
        ...(failure ? { report: json({ steps, warnings, failure: { at: telemetry.steps.find((item) => item.status === 'active')?.key ?? null, error: failure.first, trace: failure.trace.slice(0, 6000), ffmpeg: failure.ffmpeg.slice(-6000), graph: lastGraph.slice(0, 20000) } }) } : {}),
      },
      true,
    );
  } finally {
    clearInterval(watcher);
    if (!dry) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The file name a download saves under. */
export const exportFileName = (name: string): string => exportTitle(name);
