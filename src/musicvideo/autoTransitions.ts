/**
 * "Auto transitions" (storyboard, shoot and master): one click and the director cuts the whole video
 * to the music, the way an editor would, and says why at every cut. Free (no AI call, pure DSP).
 *
 *   ON THE BEAT    each cut between two neighbouring scenes moves onto the song's big moment (a drop, a
 *                  breakdown, a drum roll landing), else a bar line, else the nearest beat (snapCuts);
 *                  lip-synced shots never move
 *   TRANSITIONS    chosen from what the music does at each cut (polish.ts chooseTransition): drum rolls,
 *                  drops, breakdowns, builds, section lifts and falls, the kick on the cut, the momentum
 *                  across it, the mood either side. A hard cut stays the backbone: it is NOT a must to
 *                  put a transition on every cut, and a hard kick on the cut is left a clean cut. Every
 *                  blend is centred on its cut, so its peak lands on the beat (studio/cutPlan.ts).
 *   EFFECTS        bursts over drum rolls, a bounce where they land and on drops (smartEffects)
 *   CAMERA         camera moves from the music (cameraPlan.ts): rush in onto drops, rush out on
 *                  breakdowns, close punch-ins on a chorus, kick hits, pushes, drifts
 *
 * The artist's own choices stay: hand-picked transitions (unless "every cut" is asked), their own effects
 * and camera moves, and scenes where they switched the director's effects / camera off. Everything the
 * run changes is snapshotted first (mv_projects.auto_transitions), so Undo puts it all back.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAMERA_LABELS, type CameraMove } from '../media/camera.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { parseEdits, type ClipEdits } from '../studio/clipEdits.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { planCamera, resolveHits } from './cameraPlan.js';
import { pickTransitions, smartEffects, snapCuts, songOnTimeline, type CutScene, type SongAnalysis } from './polish.js';
import { access, load } from './service.js';
import { moodOf } from './songFeel.js';

export type AutoStage = 'STORYBOARD' | 'SHOOT' | 'MASTER';

export interface AutoOptions {
  stage: AutoStage;
  /** Also re-pick the transitions the artist set by hand. */
  everyCut: boolean;
  /** Move cuts onto the beat (non-lip-synced neighbours only). */
  snap: boolean;
  effects: boolean;
  camera: boolean;
}

export interface AutoReport {
  at: string;
  stage: AutoStage;
  bpm: number | null;
  /** Every cut: where it is, what it got and why ("kept" = the artist's own). */
  cuts: { sceneId: string; position: number; at: number; transition: string; reason: string; kept: boolean }[];
  snapped: { sceneId: string; position: number; from: number; to: number }[];
  effects: { sceneId: string; position: number; effects: string[] }[];
  camera: { sceneId: string; position: number; moves: string[] }[];
  summary: { cuts: number; hardCuts: number; transitions: number; kept: number; snapped: number; effects: number; cameraMoves: number };
}

interface Snapshot {
  id: string;
  transition: string;
  transitionMode: string;
  durationSec: number;
  edits: unknown;
}

type SceneRow = CutScene & { edits: unknown };

/** The scenes the stage works on: every scene on the storyboard / shoot, the locked ones on the master. */
async function scenesFor(projectId: string, stage: AutoStage): Promise<SceneRow[]> {
  const rows = await sql<{ id: string; position: number; durationSec: string | number; lipSync: boolean; transition: string; transitionMode: string; edits: unknown; locked: boolean }[]>`
    SELECT id, position, duration_sec, lip_sync, transition, transition_mode, edits, (shot_approved_at IS NOT NULL) AS locked
    FROM studio_scenes WHERE project_id = ${projectId} AND COALESCE(edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY position`;
  return rows.filter((row) => stage !== 'MASTER' || row.locked).map((row) => ({ id: row.id, position: row.position, durationSec: Number(row.durationSec), lipSync: row.lipSync, transition: row.transition, transitionMode: row.transitionMode, edits: row.edits }));
}

async function songFor(projectId: string, musicAssetId: string | null): Promise<SongAnalysis> {
  if (!musicAssetId) throw AppError.badRequest('Upload the song first: the transitions are cut to it.');
  const [music] = await sql<{ key: string }[]>`SELECT key FROM studio_assets WHERE id = ${musicAssetId} AND status = 'READY'`;
  if (!music) throw AppError.badRequest('The song is still processing. Try again in a moment.');
  const dir = await mkdtemp(join(tmpdir(), 'mv-auto-'));
  try {
    return await songOnTimeline(projectId, music.key, dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Moves that don't share seconds with the artist's own zoom moves (theirs always win). */
function besideOwn(own: readonly CameraMove[], planned: readonly CameraMove[]): CameraMove[] {
  return planned.filter((move) => !own.some((mine) => move.start < mine.end && move.end > mine.start));
}

export async function runAutoTransitions(auth: AuthContext, workspaceId: string, projectId: string, options: AutoOptions): Promise<{ report: AutoReport }> {
  await access(auth, workspaceId, true);
  const { project } = await load(workspaceId, projectId);
  const scenes = await scenesFor(projectId, options.stage);
  if (scenes.length < 2 && !options.camera && !options.effects) throw AppError.badRequest(options.stage === 'MASTER' ? 'Lock at least two scenes first: transitions go between them.' : 'Add at least two scenes first: transitions go between them.');
  if (scenes.length === 0) throw AppError.badRequest('There are no scenes to work on yet.');
  const song = await songFor(projectId, project.musicAssetId);
  if (!song.beats.length) throw AppError.badRequest('The song has no beat the director can follow (it may still be analysing). Try again in a minute.');

  const snapshot: Snapshot[] = scenes.map((scene) => ({ id: scene.id, transition: scene.transition, transitionMode: scene.transitionMode, durationSec: scene.durationSec, edits: scene.edits }));
  const report: AutoReport = { at: new Date().toISOString(), stage: options.stage, bpm: song.bpm, cuts: [], snapped: [], effects: [], camera: [], summary: { cuts: 0, hardCuts: 0, transitions: 0, kept: 0, snapped: 0, effects: 0, cameraMoves: 0 } };

  // ON THE BEAT.
  let durations = scenes.map((scene) => scene.durationSec);
  let cuts: number[];
  if (options.snap) {
    const snap = snapCuts(scenes, song);
    durations = snap.durations;
    cuts = snap.cuts;
    report.snapped = snap.snapped;
  } else {
    let at = 0;
    cuts = durations.map((length) => (at += length));
  }

  // TRANSITIONS.
  const picks = scenes.length >= 2 ? pickTransitions(scenes, cuts, song, { all: options.everyCut }) : [];
  report.cuts = picks.map((pick) => ({ sceneId: pick.sceneId, position: pick.position, at: +pick.at.toFixed(2), transition: pick.transition, reason: pick.reason, kept: pick.kept }));

  // EFFECTS + CAMERA, scene by scene on the new timeline.
  const nextEdits = new Map<string, ClipEdits>();
  let start = 0;
  for (const [index, scene] of scenes.entries()) {
    const length = durations[index]!;
    const edits = parseEdits(scene.edits);
    let changed = false;
    let next: ClipEdits = edits;
    if (options.effects && edits.smartFx && song.moments?.length) {
      const mid = Math.floor((start + length / 2) / 0.5);
      const arousal = song.arousal?.[mid];
      const valence = song.valence?.[mid];
      const placed = smartEffects({ start, length, lipSync: scene.lipSync, bpm: song.bpm, moments: song.moments, mood: arousal !== undefined && valence !== undefined ? moodOf(arousal, valence) : undefined });
      const own = edits.effects.filter((effect) => !effect.auto);
      next = { ...next, effects: [...own, ...placed].slice(0, 12) };
      changed = true;
      if (placed.length) report.effects.push({ sceneId: scene.id, position: scene.position, effects: placed.map((effect) => `${effect.effect} (${effect.why ?? ''})`) });
    }
    if (options.camera && edits.smartCamera) {
      const own = edits.camera.filter((move) => !move.auto);
      const planned = besideOwn(own, planCamera({ start, length, lipSync: scene.lipSync, song, index }));
      next = { ...next, camera: [...own, ...planned].slice(0, 16) };
      changed = true;
      if (planned.length) report.camera.push({ sceneId: scene.id, position: scene.position, moves: planned.map((move) => `${CAMERA_LABELS[move.move]} ${move.start.toFixed(1)}–${move.end.toFixed(1)} s: ${move.why ?? ''}`) });
    } else if (edits.camera.length) {
      // The artist's synced moves follow the (maybe moved) cut.
      next = { ...next, camera: resolveHits(next.camera, song, start) };
      changed = true;
    }
    if (changed) nextEdits.set(scene.id, next);
    start += length;
  }

  const moved = report.cuts.filter((cut) => !cut.kept);
  report.summary = {
    cuts: report.cuts.length,
    hardCuts: moved.filter((cut) => cut.transition === 'cut').length,
    transitions: moved.filter((cut) => cut.transition !== 'cut').length,
    kept: report.cuts.length - moved.length,
    snapped: report.snapped.length,
    effects: report.effects.reduce((sum, item) => sum + item.effects.length, 0),
    cameraMoves: report.camera.reduce((sum, item) => sum + item.moves.length, 0),
  };

  // Write it all in one transaction, with the snapshot for Undo.
  await sql.begin(async (tx) => {
    for (const [index, scene] of scenes.entries()) {
      const pick = picks.find((item) => item.sceneId === scene.id);
      const edits = nextEdits.get(scene.id);
      const duration = durations[index]!;
      if (pick && !pick.kept) await tx`UPDATE studio_scenes SET transition = ${pick.transition}, transition_mode = 'AI', updated_at = now() WHERE id = ${scene.id}`;
      if (duration !== scene.durationSec) await tx`UPDATE studio_scenes SET duration_sec = ${duration}, updated_at = now() WHERE id = ${scene.id}`;
      if (edits) await tx`UPDATE studio_scenes SET edits = ${json(edits)}, updated_at = now() WHERE id = ${scene.id}`;
    }
    await tx`UPDATE mv_projects SET auto_transitions = ${json({ report, before: snapshot })}, updated_at = now() WHERE project_id = ${projectId}`;
    await tx`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
  });

  return { report };
}

/** The last run's report (null when it never ran or was undone). */
export async function lastAutoTransitions(auth: AuthContext, workspaceId: string, projectId: string): Promise<{ report: AutoReport | null; canUndo: boolean }> {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const [row] = await sql<{ autoTransitions: { report?: AutoReport; before?: Snapshot[] } | null }[]>`SELECT auto_transitions FROM mv_projects WHERE project_id = ${projectId}`;
  return { report: row?.autoTransitions?.report ?? null, canUndo: Boolean(row?.autoTransitions?.before?.length) };
}

/** Puts every scene back the way it was before the last run (scenes deleted since are skipped). */
export async function undoAutoTransitions(auth: AuthContext, workspaceId: string, projectId: string): Promise<{ restored: number }> {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const [row] = await sql<{ autoTransitions: { before?: Snapshot[] } | null }[]>`SELECT auto_transitions FROM mv_projects WHERE project_id = ${projectId}`;
  const before = row?.autoTransitions?.before ?? [];
  if (!before.length) throw AppError.conflict('There is nothing to undo.');
  let restored = 0;
  await sql.begin(async (tx) => {
    for (const scene of before) {
      const updated = await tx`
        UPDATE studio_scenes SET transition = ${scene.transition}, transition_mode = ${scene.transitionMode}, duration_sec = ${scene.durationSec}, edits = ${json(scene.edits ?? {})}, updated_at = now()
        WHERE id = ${scene.id} AND project_id = ${projectId} RETURNING id`;
      restored += updated.length;
    }
    await tx`UPDATE mv_projects SET auto_transitions = NULL, updated_at = now() WHERE project_id = ${projectId}`;
    await tx`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
  });
  return { restored };
}

/**
 * Takes transitions off, back to clean cuts: every cut of the stage, or just the ones named. Removing them
 * all snapshots the scenes first (Undo puts them back); removing one cut marks it in the last report.
 */
export async function removeTransitions(auth: AuthContext, workspaceId: string, projectId: string, options: { stage: AutoStage; sceneIds?: string[] }): Promise<{ removed: number; report: AutoReport | null; canUndo: boolean }> {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const scenes = await scenesFor(projectId, options.stage);
  const wanted = options.sceneIds?.length ? new Set(options.sceneIds) : null;
  const targets = scenes.filter((scene) => (!wanted || wanted.has(scene.id)) && scene.transition !== 'cut');
  const [row] = await sql<{ autoTransitions: { report?: AutoReport; before?: Snapshot[] } | null }[]>`SELECT auto_transitions FROM mv_projects WHERE project_id = ${projectId}`;
  const state = row?.autoTransitions ?? {};
  const report = state.report ? { ...state.report, cuts: state.report.cuts.map((cut) => (targets.some((scene) => scene.id === cut.sceneId) ? { ...cut, transition: 'cut', reason: 'Transition removed: a clean cut.', kept: true } : cut)) } : undefined;
  if (report) {
    const moved = report.cuts.filter((cut) => !cut.kept);
    report.summary = { ...report.summary, hardCuts: moved.filter((cut) => cut.transition === 'cut').length, transitions: moved.filter((cut) => cut.transition !== 'cut').length, kept: report.cuts.length - moved.length };
  }
  // Removing them all is one step Undo can take back; one cut at a time keeps the earlier undo point.
  const before = wanted ? state.before : scenes.map((scene) => ({ id: scene.id, transition: scene.transition, transitionMode: scene.transitionMode, durationSec: scene.durationSec, edits: scene.edits }));
  if (targets.length) {
    await sql.begin(async (tx) => {
      for (const scene of targets) await tx`UPDATE studio_scenes SET transition = 'cut', transition_mode = 'MANUAL', updated_at = now() WHERE id = ${scene.id} AND project_id = ${projectId}`;
      await tx`UPDATE mv_projects SET auto_transitions = ${json({ report: report ?? null, before: before ?? [] })}, updated_at = now() WHERE project_id = ${projectId}`;
      await tx`UPDATE studio_projects SET updated_at = now() WHERE id = ${projectId}`;
    });
  }
  return { removed: targets.length, report: report ?? null, canUndo: Boolean((targets.length ? before : state.before)?.length) };
}

/**
 * Before a scene's edits are saved: its camera moves synced to the song (kick / beat / bar) get their
 * hits from where the scene sits on the timeline. Never throws (unsynced moves simply keep theirs).
 */
export async function syncCameraHits(projectId: string, sceneId: string, edits: ClipEdits): Promise<ClipEdits> {
  if (!edits.camera.some((move) => move.sync !== 'free')) return edits;
  try {
    const rows = await sql<{ id: string; durationSec: string | number }[]>`SELECT id, duration_sec FROM studio_scenes WHERE project_id = ${projectId} AND COALESCE(edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY position`;
    let start = 0;
    for (const row of rows) {
      if (row.id === sceneId) break;
      start += Number(row.durationSec);
    }
    const [project] = await sql<{ musicAssetId: string | null }[]>`SELECT music_asset_id FROM studio_projects WHERE id = ${projectId}`;
    const song = await songFor(projectId, project?.musicAssetId ?? null);
    return { ...edits, camera: resolveHits(edits.camera, song, start) };
  } catch {
    return edits;
  }
}
