/**
 * Extra moments where the footage runs out (the saved side of coverPlan.ts).
 *
 *   fillGaps          every scene longer than its real footage: unused footage next to it comes in earlier
 *                     (free), or a new scene card takes the time. The card appears at once, its script is
 *                     written in the background and goes through the director's loop like any other; nothing
 *                     is filmed until the artist presses Generate
 *   writeLongScenes   the same writer while a storyboard is being made: a scene longer than one shot keeps
 *                     its script for its first part, and every further part gets a moment of its own
 */
import { publishProgress } from '../realtime/events.js';
import { parseEdits } from '../studio/clipEdits.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import type { SceneRow, TakeSpec } from '../studio/types.js';
import { logger } from '../utils/logger.js';
import { planCover, type CoverPlan } from './coverPlan.js';
import { writeCovers, type CoverSlot, type DirectorContext } from './director.js';
import { copySceneRow, placeAfter } from './sceneTools.js';
import { whatFits } from './scriptLoop.js';
import { reading } from './scriptReading.js';
import { settleScripts } from './scriptReady.js';
import { recommendLater } from './ideas.js';
import { autoApprove, directorContext, load, touch } from './service.js';
import { scriptBasis } from './shotSplit.js';
import { linesIn, songContext } from './songmap.js';

export interface GapReport {
  /** Scene numbers closed with footage already paid for. */
  borrowed: number[];
  /** Scene numbers whose next scene, not filmed yet, is simply filmed a little longer. */
  grown: number[];
  /** Scene numbers followed by new cards. */
  covered: number[];
  /** New scene cards added. */
  cards: number;
  /** Scenes with no usable footage left in their place: to be filmed again. */
  refilm: number[];
  /** Scenes left as they are: the board is full. */
  full: number[];
}

type Row = SceneRow & { spec: TakeSpec | null; takeSeconds: number | null; ready: boolean };

/** One project at a time: two takes finishing together must not add the same card twice. */
const busy = new Map<string, Promise<unknown>>();

/** Closes the gaps of a project (all scenes, or `only`). Never throws: a failure leaves the board as it was. */
export async function fillGaps(workspaceId: string, projectId: string, only?: readonly string[]): Promise<GapReport> {
  const run = (busy.get(projectId) ?? Promise.resolve()).then(() => close(workspaceId, projectId, only));
  const settled = run.catch(() => undefined);
  busy.set(projectId, settled);
  void settled.then(() => busy.get(projectId) === settled && busy.delete(projectId));
  return run.catch((error: unknown) => {
    logger.warn({ err: error, projectId }, 'gaps could not be closed');
    return { borrowed: [], grown: [], covered: [], cards: 0, refilm: [], full: [] };
  });
}

async function close(workspaceId: string, projectId: string, only?: readonly string[]): Promise<GapReport> {
  const report: GapReport = { borrowed: [], grown: [], covered: [], cards: 0, refilm: [], full: [] };
  const rows = await sql<Row[]>`
    SELECT s.*, t.spec, t.duration_sec AS take_seconds, (t.status = 'READY' AND t.video_key IS NOT NULL) AS ready
    FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id WHERE s.project_id = ${projectId} ORDER BY s.position`;
  const overlays = rows.filter((row) => parseEdits(row.edits).overlay);
  const scenes = rows.filter((row) => !parseEdits(row.edits).overlay);
  const song = await songContext(projectId, { analyse: false }).catch(() => null);
  const beats = (song?.analysis?.beats ?? []).map((beat) => beat - (song?.songStart ?? 0)).filter((beat) => beat > 0);
  const plan: CoverPlan = planCover(
    scenes.map((row) => {
      const edits = parseEdits(row.edits);
      const wanted = !only || only.includes(row.id);
      return {
        id: row.id,
        lengthSec: Number(row.durationSec),
        trimIn: edits.trimIn,
        speed: edits.speed,
        // A scene outside `only` is read as it is: its own gap is not touched now.
        takeSec: row.ready && row.takeSeconds ? Math.max(Number(row.takeSeconds), wanted ? 0 : edits.trimIn + Number(row.durationSec) * edits.speed + 0.1) : null,
        sung: Boolean(row.spec?.lipSync),
        locked: Boolean(row.shotApprovedAt),
      };
    }),
    beats,
  );
  if (!plan.short.length) return report;

  const { limits } = await getStudioSettings();
  // No room for the new cards: those scenes are left alone and said so, the free fixes still go through.
  let room = Math.max(0, limits.maxScenes - rows.length);
  const skip = new Set<string>();
  for (const item of plan.short) {
    const number = item.index + 1;
    if (item.by === 'borrow') report.borrowed.push(number);
    else if (item.by === 'grow') report.grown.push(number);
    else if (item.by === 'refilm') report.refilm.push(number);
    else {
      const cards = plan.covers.filter((cover) => cover.afterId === item.id).length;
      if (cards > room) {
        skip.add(item.id);
        report.full.push(number);
        continue;
      }
      room -= cards;
      report.covered.push(number);
    }
  }
  const byId = new Map(scenes.map((row) => [row.id, row]));
  for (const change of plan.changes) {
    if (skip.has(change.id)) continue;
    const row = byId.get(change.id)!;
    await sql`UPDATE studio_scenes SET duration_sec = ${change.lengthSec}, edits = ${json({ ...parseEdits(row.edits), trimIn: change.trimIn })}, updated_at = now() WHERE id = ${change.id}`;
    // A clip laid over the part that went to the next picture goes with it.
    const index = scenes.indexOf(row);
    for (const overlay of overlays) {
      const edits = parseEdits(overlay.edits);
      if (edits.overlay?.on !== row.id || edits.overlay.at < change.lengthSec || change.lengthSec >= Number(row.durationSec) || plan.covers.some((cover) => cover.afterId === row.id)) continue;
      const next = scenes[index + 1];
      if (next) await sql`UPDATE studio_scenes SET edits = ${json({ ...edits, overlay: { ...edits.overlay, on: next.id, at: +(edits.overlay.at - change.lengthSec).toFixed(2) } })}, updated_at = now() WHERE id = ${overlay.id}`;
    }
  }

  const made: { id: string; slot: CoverSlot }[] = [];
  const last = new Map<string, string>();
  for (const cover of plan.covers) {
    if (skip.has(cover.afterId)) continue;
    const row = byId.get(cover.afterId)!;
    const after = scenes[scenes.indexOf(row) + 1];
    const words = song ? linesIn(song, cover.at, cover.at + cover.seconds).map((line) => line.text.trim()).join(' / ').slice(0, 300) : '';
    const place = [row.location, row.timeOfDay].filter(Boolean).join(', ');
    const id = await copySceneRow(row.id, {
      kind: row.kind === 'OUTRO' ? 'OUTRO' : 'STORY',
      title: 'Extra moment',
      subtitle: words ? words.split(' / ')[0]!.slice(0, 120) : '',
      description: `An extra moment${place ? ` at ${place}` : ''}: the footage of the scene before ends here. Its script is being written.`,
      prompt: null,
      shot: 'close-up',
      duration_sec: cover.seconds,
      lip_sync: false,
      mode: row.characterIds.length ? 'NARRATIVE' : 'BROLL',
      lyric: words || null,
      emotion: null,
      intensity: null,
      reference: null,
      approved_at: null,
    });
    // Its own picture: never the photo, the moves or the edits of the scene it follows.
    await sql`UPDATE studio_scenes SET photo_asset_ids = '{}'::uuid[], moves = '[]'::jsonb, edits = '{}'::jsonb, split = NULL, ideas = NULL WHERE id = ${id}`;
    // Cutaways are cut to, not blended into; the blend the artist chose now leads out of the new card.
    if (!last.has(row.id)) {
      if (row.kind === 'OUTRO') await sql`UPDATE studio_scenes SET kind = 'STORY' WHERE id = ${row.id}`;
      await sql`UPDATE studio_scenes SET transition = 'cut', updated_at = now() WHERE id = ${row.id}`;
      const length = plan.changes.find((change) => change.id === row.id)?.lengthSec ?? Number(row.durationSec);
      for (const overlay of overlays) {
        const edits = parseEdits(overlay.edits);
        if (edits.overlay?.on !== row.id || edits.overlay.at < length) continue;
        await sql`UPDATE studio_scenes SET edits = ${json({ ...edits, overlay: { ...edits.overlay, on: id, at: +(edits.overlay.at - length).toFixed(2) } })}, updated_at = now() WHERE id = ${overlay.id}`;
      }
    } else {
      await sql`UPDATE studio_scenes SET transition = 'cut' WHERE id = ${last.get(row.id)!}`;
    }
    await placeAfter(projectId, id, last.get(row.id) ?? row.id);
    last.set(row.id, id);
    made.push({
      id,
      slot: {
        seconds: cover.seconds,
        fits: whatFits(cover.seconds),
        words,
        before: { description: row.description, prompt: row.prompt, shot: row.shot },
        after: after ? { description: after.description, shot: after.shot } : null,
        location: row.location ?? '',
        timeOfDay: row.timeOfDay ?? '',
        costume: row.costume ?? '',
        characterIds: row.characterIds,
      },
    });
  }
  report.cards = made.length;
  await touch(projectId);
  logger.info({ projectId, borrowed: report.borrowed.length, grown: report.grown.length, cards: report.cards, refilm: report.refilm.length, full: report.full.length }, 'gaps closed');
  if (made.length) void write(workspaceId, projectId, made);
  return report;
}

/** The new cards' scripts, in the background: written together, then read by the director's loop. */
async function write(workspaceId: string, projectId: string, made: { id: string; slot: CoverSlot }[]): Promise<void> {
  const ids = made.map((item) => item.id);
  const done = reading.start(ids);
  try {
    const { project, mv } = await load(workspaceId, projectId);
    const context = await directorContext(project, mv);
    const board = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} AND prompt IS NOT NULL ORDER BY position`;
    const moments = await writeCovers(context, board.map(boardLine), made.map((item) => item.slot));
    for (const [index, { id, slot }] of made.entries()) {
      const moment = moments[index];
      if (!moment) continue;
      const text = { description: moment.description.slice(0, 1000), prompt: moment.prompt.slice(0, 2000) };
      // One shot by design (`kept`): the loop corrects it, and never splits it and moves the song.
      const kept = scriptBasis({ ...text, durationSec: slot.seconds });
      await sql`
        UPDATE studio_scenes SET title = ${moment.title.slice(0, 80)}, subtitle = ${moment.subtitle.slice(0, 120)}, description = ${text.description}, prompt = ${text.prompt}, shot = ${moment.shot},
          mode = ${moment.mode}, character_ids = ${moment.characterIds}::uuid[], features_subject = ${moment.characterIds.length > 0}, split = ${json({ kept })}, updated_at = now()
        WHERE id = ${id} AND prompt IS NULL`;
    }
    await sql`
      UPDATE studio_scenes SET description = 'An extra moment here: the footage of the scene before ends. Write what we see, or ask for a script.'
      WHERE id = ANY(${ids}::uuid[]) AND prompt IS NULL`;
    await autoApprove(projectId);
    await touch(projectId);
  } catch (error) {
    logger.warn({ err: error, projectId }, 'extra moments could not be written; the cards stay for the artist to write');
    await sql`UPDATE studio_scenes SET description = 'An extra moment here: the footage of the scene before ends. Write what we see, or ask for a script.' WHERE id = ANY(${ids}::uuid[]) AND prompt IS NULL`.catch(() => undefined);
  } finally {
    done();
  }
  const written = await sql<{ id: string }[]>`SELECT id FROM studio_scenes WHERE id = ANY(${ids}::uuid[]) AND prompt IS NOT NULL`.catch(() => []);
  if (written.length) {
    await settleScripts(workspaceId, projectId, written.map((row) => row.id), { ownScripts: true }).catch((error: unknown) => logger.warn({ err: error, projectId }, 'extra moments not read yet (they are read before filming)'));
    recommendLater(workspaceId, projectId, { sceneIds: written.map((row) => row.id) });
  }
  publishProgress({ kind: 'studio', workspaceId, projectId, stage: 'STORY', status: 'DONE', progress: 100, detail: 'extra moments written' });
}

const boardLine = (scene: { description: string; location?: string | null; shot: string }, index: number): string => `S${index} ${scene.shot}${scene.location ? ` @ ${scene.location.slice(0, 60)}` : ''}: ${scene.description.replace(/\s+/g, ' ').slice(0, 170)}`;

interface LongScene {
  title: string;
  subtitle?: string;
  description: string;
  prompt: string;
  shot: string;
  durationSec: number;
  characterIds: string[];
  costume: string;
  location: string;
  timeOfDay: string;
  lyric: string;
  mode?: string | null;
  speed?: string;
}

/** Scenes added because one was longer than a shot (`extra`): each gets a new moment of its own, in place. Not answered: the text they have stays. */
export async function writeLongScenes(context: DirectorContext, scenes: LongScene[], extra: ReadonlySet<object>): Promise<void> {
  const at = scenes.flatMap((scene, index) => (extra.has(scene) && index > 0 ? [index] : []));
  if (!at.length) return;
  try {
    const moments = await writeCovers(
      context,
      scenes.filter((scene) => !extra.has(scene)).map(boardLine),
      at.map((index) => {
        const scene = scenes[index]!;
        // The scene it was cut from (the one before may be another extra moment).
        let from = index - 1;
        while (from > 0 && extra.has(scenes[from]!)) from -= 1;
        const before = scenes[from]!;
        const after = scenes.slice(index + 1).find((item) => !extra.has(item));
        return {
          seconds: scene.durationSec,
          fits: whatFits(scene.durationSec),
          words: scene.lyric,
          before: { description: before.description, prompt: before.prompt, shot: before.shot },
          after: after ? { description: after.description, shot: after.shot } : null,
          location: scene.location,
          timeOfDay: scene.timeOfDay,
          costume: scene.costume,
          characterIds: scene.characterIds,
        };
      }),
    );
    for (const [offset, index] of at.entries()) {
      const moment = moments[offset];
      if (!moment) continue;
      const { title, subtitle, description, prompt, shot, mode, characterIds } = moment;
      Object.assign(scenes[index]!, { title, subtitle, description, prompt, shot, mode, characterIds, speed: 'normal' });
    }
  } catch (error) {
    logger.warn({ err: error }, 'extra moments for long scenes could not be written; the scene carries on instead');
  }
}

/** What happened, in plain words ('' when there was nothing to do). */
export function gapsText(report: GapReport): string {
  const list = (numbers: number[]): string => `scene${numbers.length === 1 ? '' : 's'} ${numbers.join(', ')}`;
  return [
    report.borrowed.length ? `${list(report.borrowed)} ended before ${report.borrowed.length === 1 ? 'its' : 'their'} time: the next shot now comes in earlier, with footage you already have.` : '',
    report.grown.length ? `After ${list(report.grown)}, the next scene will be filmed a little longer.` : '',
    report.cards ? `${report.cards} new scene card${report.cards === 1 ? '' : 's'} after ${list(report.covered)}, where the footage ends: the script${report.cards === 1 ? ' is' : 's are'} being written. Nothing is filmed until you press Generate.` : '',
    report.refilm.length ? `${list(report.refilm)} no longer ${report.refilm.length === 1 ? 'has' : 'have'} footage for ${report.refilm.length === 1 ? 'its' : 'their'} place in the song: generate ${report.refilm.length === 1 ? 'it' : 'them'} again.` : '',
    report.full.length ? `No room for a new card after ${list(report.full)} (the board is full): delete a scene, or shorten ${report.full.length === 1 ? 'it' : 'them'}.` : '',
  ]
    .filter(Boolean)
    .map((text) => text.charAt(0).toUpperCase() + text.slice(1))
    .join(' ');
}
