/**
 * Fit to sync: lip-synced footage back on its words after the storyboard was edited.
 *
 * A lip-synced take was filmed to one slice of the song (spec.music.start, saved on the take). The
 * scene plays it from its trim-in, so it is in sync when
 *     song start + scene start (Σ lengths before it) = spec.music.start + trimIn
 * Trimming, moving or resizing scenes moves the scene start; this puts the footage back:
 *   footage   the trim-in is changed so the take starts on the right word (free, nothing else moves)
 *   cut       the footage has no head room left (the scene now starts before its slice): the cut
 *             with the scene before moves later by the difference (that scene grows, this one
 *             shrinks), so every other scene stays where it is
 * Lip-synced shots always play at 1x. Scenes that cannot be fitted (the scene before has no room) are
 * reported, never forced. A scene whose real footage now ends before it does is never looped or frozen:
 * covers.ts gives the time left to unused footage next to it, or to a new scene card of its own.
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { parseEdits } from '../studio/clipEdits.js';
import { json, sql } from '../studio/sql.js';
import type { TakeSpec } from '../studio/types.js';
import { logger } from '../utils/logger.js';
import { fillGaps, gapsText } from './covers.js';
import { SCENE_MAX as MAX, SCENE_MIN as MIN } from './coverPlan.js';
import { access, assertStage, load, SCENE_STAGES, view } from './service.js';

/** Off by less than this (seconds) is in sync (about a frame). */
const TOLERANCE = 0.04;

interface Row {
  id: string;
  position: number;
  durationSec: number;
  lipSync: boolean;
  locked: boolean;
  edits: unknown;
  spec: TakeSpec | null;
  takeSeconds: number | null;
  ready: boolean;
}

export interface FitReport {
  /** Scenes put back on their words. */
  fitted: number[];
  /** Scenes already in sync. */
  inSync: number[];
  /** Scenes that could not be fitted, and why. */
  notes: string[];
}

/**
 * Fits the lip-synced scenes (all, or `only`) of a project. Never throws: a failure is logged and
 * reported as a note.
 */
export async function fitSceneSync(projectId: string, only?: readonly string[] | null): Promise<FitReport> {
  const report: FitReport = { fitted: [], inSync: [], notes: [] };
  try {
    const [project] = await sql<{ songStart: number | null; kind: string }[]>`SELECT (brief->>'songStart')::float8 AS song_start, kind FROM studio_projects WHERE id = ${projectId}`;
    if (!project || project.kind !== 'MUSIC_VIDEO') return report;
    const songStart = Math.max(0, Number(project.songStart ?? 0));
    const rows = await sql<Row[]>`
      SELECT s.id, s.position, s.duration_sec, s.lip_sync, (s.shot_approved_at IS NOT NULL) AS locked, s.edits, t.spec,
        t.duration_sec AS take_seconds, (t.status = 'READY' AND t.video_key IS NOT NULL) AS ready
      FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id
      WHERE s.project_id = ${projectId} AND COALESCE(s.edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY s.position`;
    const lengths = rows.map((row) => Number(row.durationSec));
    const startOf = (index: number): number => lengths.slice(0, index).reduce((sum, value) => sum + value, 0);

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      if (only && !only.includes(row.id)) continue;
      const songAt = row.ready && row.spec?.lipSync && row.spec.music ? row.spec.music.start - songStart : null;
      if (songAt === null) continue;
      const scene = index + 1;
      const edits = parseEdits(row.edits);
      const planned = startOf(index);
      let trimIn = +(planned - songAt).toFixed(3);
      if (Math.abs(trimIn - edits.trimIn) < TOLERANCE && edits.speed === 1) {
        report.inSync.push(scene);
        continue;
      }
      if (trimIn < 0) {
        // Starts before its slice: move the cut with the scene before later by the difference.
        const shift = -trimIn;
        const previous = index > 0 ? rows[index - 1]! : null;
        const grown = previous ? lengths[index - 1]! + shift : 0;
        const shrunk = lengths[index]! - shift;
        if (!previous || grown > MAX || shrunk < MIN) {
          report.notes.push(`Scene ${scene} starts ${shift.toFixed(1)} s before the part of the song it was filmed for, and the scene before has no room to take it: regenerate scene ${scene}, or drag its start later.`);
          continue;
        }
        lengths[index - 1] = +grown.toFixed(2);
        lengths[index] = +shrunk.toFixed(2);
        await sql`UPDATE studio_scenes SET duration_sec = ${lengths[index - 1]!}, updated_at = now() WHERE id = ${previous.id}`;
        await sql`UPDATE studio_scenes SET duration_sec = ${lengths[index]!}, updated_at = now() WHERE id = ${row.id}`;
        trimIn = 0;
      }
      if (trimIn > 9) {
        report.notes.push(`Scene ${scene} now sits ${trimIn.toFixed(1)} s after the part of the song it was filmed for: regenerate it for its new place.`);
        continue;
      }
      await sql`UPDATE studio_scenes SET edits = ${json({ ...edits, trimIn: Math.max(0, trimIn), speed: 1 })}, updated_at = now() WHERE id = ${row.id}`;
      report.fitted.push(scene);
    }
  } catch (error) {
    logger.warn({ err: error, projectId }, 'fit to sync failed');
    report.notes.push('Fit to sync could not finish. Try again.');
  }
  return report;
}

/**
 * "Fit to sync" on the storyboard: one scene, or every lip-synced scene. With `fill`, scenes whose footage
 * ends early are then closed with real footage or new scene cards (not while an edge is still being dragged).
 */
export async function fitSync(auth: AuthContext, workspaceId: string, projectId: string, sceneId?: string | null, fill = false) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const report = await fitSceneSync(projectId, sceneId ? [sceneId] : null);
  if (fill) {
    const text = gapsText(await fillGaps(workspaceId, projectId));
    if (text) report.notes.push(text);
  }
  return { project: await view(auth, workspaceId, projectId), report };
}

/** "Close the gaps": every scene longer than its footage, solved without stretching or repeating anything. Free. */
export async function closeGaps(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const report = await fillGaps(workspaceId, projectId);
  return { project: await view(auth, workspaceId, projectId), report: { ...report, text: gapsText(report) || 'Every scene has enough real footage: nothing loops or freezes.' } };
}
