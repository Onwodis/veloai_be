/**
 * Scripts ready to film (the saved side of scriptLoop.ts). One rule, held on the server for every way of
 * filming: no script reaches the video engine until it came out of the director's loop, or the artist
 * said "film it as I wrote it". Nothing is charged for the reading or for a refusal.
 *
 *   settleScripts     runs the loop on saved scenes and saves what it did: corrected scripts, and a script
 *                     with several moments becomes one scene per moment in its place (the same cast,
 *                     wardrobe, place, venue, props and settings), so the storyboard and the scene ideas
 *                     show the real scene cards
 *   settleLater       the same, after the answer has gone out (a script just written or edited by the AI)
 *   readScript        one scene, nothing changed on it: what is wrong and the corrected version
 *   assertReady       the gate in front of filming one scene
 *   keepAsWritten     the artist films their own words
 *   putBack           their words before the director corrected them
 */
import { env } from '../config/env.js';
import { publishProgress } from '../realtime/events.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import { ACTIVE_TAKE, type SceneRow, type TakeRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { fillImpliedCast } from './cast.js';
import { reading } from './scriptReading.js';
import { runScriptLoop, type LoopItem, type LoopResult, type LoopScene } from './scriptLoop.js';
import { replaceWithParts } from './sceneTools.js';
import { directorContext, load, touch } from './service.js';
import { setRows, setsForScene, type SetRow } from './setPick.js';
import { linkNewScenes } from './venuePlan.js';
import { wornWords, type IdeaPerson } from './ideasPlan.js';
import { recommendLater } from './ideas.js';
import { store } from '../accessories/service.js';
import type { Accessory } from '../accessories/types.js';
import { checkBasis, currentCheck, readyToFilm, scriptBasis, type CheckedScene, type ScriptCheck, type ScriptIssue, type SplitState } from './shotSplit.js';

const hasOverlay = (scene: SceneRow): boolean => Boolean((scene.edits as { overlay?: unknown } | null)?.overlay);

/** A saved scene as the loop reads it. */
function toLoop(scene: SceneRow, sets: readonly SetRow[], things: readonly Accessory[], people: readonly IdeaPerson[]): LoopScene {
  const picks = setsForScene(scene, sets, things);
  const touched = scene.setting?.touch ? `in this scene: ${scene.setting.touch}` : '';
  const worn = wornWords(scene, people);
  const set = [touched, picks.venue ? `${picks.venue.name}: ${picks.venue.description}` : '', picks.props.length ? `props: ${picks.props.map((prop) => `${prop.name} (${prop.description})`).join('; ')}` : ''].filter(Boolean).join('; ');
  return {
    kind: scene.kind ?? 'STORY',
    title: scene.title ?? '',
    subtitle: scene.subtitle ?? '',
    description: scene.description,
    prompt: scene.prompt ?? '',
    shot: scene.shot,
    transition: scene.transition,
    durationSec: scene.durationSec,
    characterIds: scene.characterIds ?? [],
    costume: scene.costume ?? '',
    location: scene.location ?? '',
    timeOfDay: scene.timeOfDay ?? '',
    lyric: scene.lyric ?? '',
    lipSync: scene.lipSync,
    mode: scene.mode ?? null,
    emotion: scene.emotion ?? null,
    intensity: scene.intensity ?? null,
    ...(set ? { set } : {}),
    ...(worn ? { worn } : {}),
    ...(scene.setting ? { setting: scene.setting } : {}),
    // Kept as one shot by the artist, shown over another scene, or re-creating a clip: never split.
    keepWhole: scene.split?.kept === scriptBasis(scene) || hasOverlay(scene) || Boolean(scene.reference),
  };
}

/** The verdict as it is stored on the scene, for exactly the text saved with it. Null when nothing was read. */
export function checkFor(result: LoopResult | undefined, saved: CheckedScene, was: ScriptCheck['was'] = null): ScriptCheck | null {
  if (!result || result.verdict === 'UNREAD') return null;
  return {
    basis: checkBasis(saved),
    at: new Date().toISOString(),
    verdict: result.verdict,
    scores: result.scores,
    issues: (result.verdict === 'READY' ? result.found : result.left).slice(0, 5),
    moments: result.moments,
    rounds: result.rounds,
    ...(was ? { was } : {}),
  };
}

async function saveCheck(scene: SceneRow, check: ScriptCheck): Promise<void> {
  const state: SplitState = { ...(scene.split ?? {}), check };
  await sql`UPDATE studio_scenes SET split = ${json(state)} WHERE id = ${scene.id}`;
}

export interface Settled {
  /** Scenes read in this run. */
  read: number;
  /** Numbers (1-based, as they were) of the scripts corrected. */
  fixed: number[];
  /** Scripts that became several scenes. */
  split: { number: number; parts: number }[];
  /** Still not right: the artist decides (nothing of them is filmed). */
  needs: { sceneId: string; number: number; issues: ScriptIssue[]; moments: string[] }[];
  /** The AI did not answer for these. */
  unread: number[];
}

export interface SettleOptions {
  /** Scripts the director wrote: corrected freely, and squeezed to their strongest moment when the board is full. */
  ownScripts?: boolean;
  rounds?: number;
  onProgress?: (step: string, fraction: number) => Promise<void> | void;
}

/** Reads, corrects and splits the scripts of these scenes, and saves the result (only where the scene did not change meanwhile). */
export async function settleScripts(workspaceId: string, projectId: string, sceneIds: readonly string[], options: SettleOptions = {}): Promise<Settled> {
  const out: Settled = { read: 0, fixed: [], split: [], needs: [], unread: [] };
  // Scripts the director just wrote: each scene gets its venue first, so a place that comes back is judged, split and filmed as one place.
  if (options.ownScripts) await linkNewScenes(workspaceId, projectId);
  const { project, mv } = await load(workspaceId, projectId);
  const [context, rows, sets, settings, things] = await Promise.all([
    directorContext(project, mv),
    sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`,
    setRows(projectId).catch(() => [] as SetRow[]),
    getStudioSettings(),
    store(project.createdById),
  ]);
  const only = rows.flatMap((row, index) => (sceneIds.includes(row.id) && !readyToFilm(row) && (row.prompt ?? row.description).trim() ? [index] : []));
  if (!only.length) return out;
  // Who the words put in the shot, ticked first (filming does the same): the script is judged with its real cast.
  await fillImpliedCast(projectId, only.map((index) => rows[index]!));
  const done = reading.start(only.map((index) => rows[index]!.id));
  try {
    const items = await runScriptLoop(context, rows.map((row) => toLoop(row, sets, things, context.characters)), {
      only,
      room: Math.max(0, settings.limits.maxScenes - rows.length),
      ...(options.rounds ? { rounds: options.rounds } : {}),
      ...(options.ownScripts ? { ownScripts: true } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    for (const index of only) {
      const row = rows[index]!;
      const number = index + 1;
      const mine = items.filter((item) => item.from === index);
      const saved = await saveItems(projectId, row, mine, Boolean(options.ownScripts));
      if (saved === 'CHANGED') continue;
      out.read += 1;
      const first = mine[0]!;
      if (mine.length > 1) out.split.push({ number, parts: mine.length });
      else if (first.result.verdict === 'UNREAD') out.unread.push(number);
      else if (first.result.verdict === 'FIX') out.needs.push({ sceneId: row.id, number, issues: first.result.left, moments: first.result.moments });
      else if (first.result.rewritten) out.fixed.push(number);
    }
    await touch(projectId);
  } finally {
    done();
  }
  logger.info({ projectId, read: out.read, fixed: out.fixed.length, split: out.split.length, needs: out.needs.length, unread: out.unread.length }, 'scripts settled');
  return out;
}

/** Saves one scene's outcome. CHANGED: the artist edited it (or it started filming) while it was read: theirs wins. */
async function saveItems(projectId: string, before: SceneRow, items: LoopItem<LoopScene>[], own: boolean): Promise<'SAVED' | 'CHANGED'> {
  const [row] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${before.id} AND project_id = ${projectId}`;
  if (!row || checkBasis(row) !== checkBasis(before)) return 'CHANGED';
  const [busy] = await sql<{ id: string }[]>`SELECT id FROM studio_takes WHERE scene_id = ${row.id} AND status IN ${sql(ACTIVE_TAKE as TakeRow['status'][])} LIMIT 1`;
  if (busy) return 'CHANGED';
  if (items.length > 1) {
    await replaceWithParts(
      projectId,
      row,
      items.map(({ scene }) => scene),
      items.map(({ scene, result }) => {
        const check = checkFor(result, { ...scene, split: null });
        return check ? { check } : null;
      }),
    );
    return 'SAVED';
  }
  const { scene, result } = items[0]!;
  if (result.verdict === 'UNREAD') return 'SAVED';
  // An artist's script is only replaced by one that passed; the director's own by its best version.
  const take = result.rewritten && (result.verdict === 'READY' || own);
  const text = take ? { description: scene.description.slice(0, 1000), prompt: scene.prompt.slice(0, 2000) } : { description: row.description, prompt: row.prompt };
  if (take) await sql`UPDATE studio_scenes SET description = ${text.description}, prompt = ${text.prompt}, updated_at = now() WHERE id = ${row.id}`;
  const check = checkFor(result, { ...row, ...text }, take && !own ? { description: row.description, prompt: row.prompt } : null)!;
  if (!take && result.rewritten) check.suggestion = { description: scene.description.slice(0, 1000), prompt: scene.prompt.slice(0, 2000), passed: false };
  await saveCheck(row, check);
  return 'SAVED';
}

/** After an AI just wrote a script: read, corrected and split in the background; the cards update when it is done. */
export function settleLater(workspaceId: string, projectId: string, sceneIds: readonly string[], options: SettleOptions = {}): void {
  if (!sceneIds.length) return;
  void settleScripts(workspaceId, projectId, sceneIds, options)
    .catch((error: unknown) => logger.warn({ err: error, projectId }, 'script loop after writing failed (the scripts are read before filming instead)'))
    .finally(() => publishProgress({ kind: 'studio', workspaceId, projectId, stage: 'STORY', status: 'DONE', progress: 100, detail: 'scripts read' }))
    // A scene just planned gets its venue, look and costume ideas too (ideas.ts; once, for exactly these scenes).
    .then(() => (options.ownScripts ? recommendLater(workspaceId, projectId, { sceneIds }) : undefined));
}

/* ------------------------------------------------------------------ one scene, nothing changed on it */

export interface ScriptReading {
  ready: boolean;
  /** It held several moments and is now this many scenes (the first keeps this scene's id). */
  splitInto?: number;
  /** The AI did not answer: nothing is known about this script. */
  unavailable: boolean;
  check: ScriptCheck | null;
}

/** Reads one script through the loop and keeps the verdict on the scene. The artist's words are not touched, except that a script holding several moments becomes one scene per moment. */
export async function readScript(workspaceId: string, projectId: string, sceneId: string): Promise<ScriptReading & { scene: SceneRow; cached: boolean }> {
  // Being read right now (it was just written): wait for that result instead of paying for a second one.
  await reading.wait(sceneId);
  const { project, mv } = await load(workspaceId, projectId);
  const rows = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`;
  const index = rows.findIndex((row) => row.id === sceneId);
  const scene = rows[index];
  if (!scene) throw AppError.notFound('Scene');
  const known = currentCheck(scene);
  if (known) return { scene, ready: known.verdict !== 'FIX', unavailable: false, check: known, cached: true };
  await fillImpliedCast(projectId, [scene]);
  const done = reading.start([sceneId]);
  try {
    const [context, sets, things] = await Promise.all([directorContext(project, mv), setRows(projectId).catch(() => [] as SetRow[]), store(project.createdById)]);
    // Several moments are split right here, before anything is filmed (one scene per moment, the same cast,
    // wardrobe, place, light, venue and props); the parts are read like any other script.
    const settings = await getStudioSettings();
    const items = await runScriptLoop(context, rows.map((row) => toLoop(row, sets, things, context.characters)), { only: [index], room: Math.max(0, settings.limits.maxScenes - rows.length) });
    const mine = items.filter((entry) => entry.from === index);
    if (mine.length > 1) {
      const saved = await saveItems(projectId, scene, mine, false);
      if (saved === 'SAVED') {
        await touch(projectId);
        const [first] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId}`;
        return { scene: first ?? scene, ready: false, unavailable: false, check: (first && currentCheck(first)) || null, cached: false, splitInto: mine.length };
      }
    }
    const item = mine[0]!;
    if (item.result.verdict === 'UNREAD') return { scene, ready: false, unavailable: true, check: null, cached: false };
    const passed = item.result.verdict === 'READY';
    const check: ScriptCheck = item.result.rewritten
      ? {
          ...checkFor({ ...item.result, verdict: 'FIX', left: item.result.found }, scene)!,
          suggestion: { description: item.scene.description.slice(0, 1000), prompt: item.scene.prompt.slice(0, 2000), passed },
        }
      : checkFor(item.result, scene)!;
    // Only while the scene is still the one that was read.
    const [now] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId}`;
    if (now && checkBasis(now) === check.basis) await saveCheck(now, check);
    return { scene, ready: check.verdict === 'READY', unavailable: false, check, cached: false };
  } finally {
    done();
  }
}

/** What the front end needs to open the script window on a refusal. */
export class ScriptNotReady extends AppError {
  constructor(message: string, details: { sceneId: string; unavailable: boolean; splitInto?: number }) {
    super(409, 'SCRIPT_NOT_READY', message, details);
  }
}

/** The gate: throws (nothing filmed, nothing charged) unless this scene's script is ready. */
export async function assertReady(workspaceId: string, projectId: string, sceneId: string): Promise<void> {
  const { ready, unavailable, check, scene, splitInto } = await readScript(workspaceId, projectId, sceneId);
  if (ready) return;
  const [{ number } = { number: scene.position + 1 }] = await sql<{ number: number }[]>`SELECT count(*)::int AS number FROM studio_scenes WHERE project_id = ${projectId} AND position <= ${scene.position}`;
  if (splitInto) throw new ScriptNotReady(`Scene ${number} held several moments, so it is now ${splitInto} scenes (${number} to ${number + splitInto - 1}) with the same people, wardrobe, place and props. Nothing was filmed and no video tokens were used: check the new cards and press Generate on them.`, { sceneId, unavailable: false, splitInto });
  if (unavailable) throw new ScriptNotReady(`${env.BOT_NAME} could not read scene ${number}'s script just now, so it was not filmed and no video tokens were used. Try again in a moment, or choose “Generate as written”.`, { sceneId, unavailable: true });
  const why = check && check.moments.length >= 2 ? `it holds ${check.moments.length} moments and one shot can only film one` : (check?.issues[0]?.problem ?? 'it would probably be filmed wrong');
  throw new ScriptNotReady(`Scene ${number} was not filmed and no video tokens were used: ${why.replace(/\.$/, '')}. Press Generate on the scene to fix it in one click.`, { sceneId, unavailable: false });
}

/** "Generate as written": the artist films these exact words. */
export async function keepAsWritten(projectId: string, sceneId: string): Promise<void> {
  const [scene] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId} AND project_id = ${projectId}`;
  if (!scene) throw AppError.notFound('Scene');
  const known = currentCheck(scene);
  await saveCheck(scene, { basis: checkBasis(scene), at: new Date().toISOString(), verdict: 'AS_WRITTEN', scores: known?.scores ?? null, issues: known?.issues ?? [], moments: [], rounds: known?.rounds ?? 0 });
}

/** The fixed text onto the scene. The loop's own passed version is ready at once; any other text is read again before filming. */
export async function applyText(projectId: string, sceneId: string, input: { description: string; prompt: string }): Promise<void> {
  const [scene] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId} AND project_id = ${projectId}`;
  if (!scene) throw AppError.notFound('Scene');
  const offered = currentCheck(scene)?.suggestion;
  const text = { description: input.description.slice(0, 1000), prompt: input.prompt.slice(0, 2000) };
  await sql`UPDATE studio_scenes SET description = ${text.description}, prompt = ${text.prompt}, updated_at = now() WHERE id = ${sceneId}`;
  if (!offered || offered.description !== text.description || offered.prompt !== text.prompt) return;
  const known = currentCheck(scene)!;
  // Choosing the director's best version is the artist's go-ahead, also when the loop still had a doubt.
  await saveCheck(scene, {
    ...known,
    basis: checkBasis({ ...scene, ...text }),
    at: new Date().toISOString(),
    verdict: offered.passed ? 'READY' : 'AS_WRITTEN',
    moments: [],
    suggestion: null,
    was: { description: scene.description, prompt: scene.prompt },
  });
}

/** "Put my words back": the script as the artist had it, filmed as written from then on. */
export async function putBack(projectId: string, sceneId: string): Promise<void> {
  const [scene] = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE id = ${sceneId} AND project_id = ${projectId}`;
  if (!scene) throw AppError.notFound('Scene');
  const was = currentCheck(scene)?.was;
  if (!was) throw AppError.badRequest('There is no earlier version of this script to put back.');
  await sql`UPDATE studio_scenes SET description = ${was.description}, prompt = ${was.prompt}, updated_at = now() WHERE id = ${sceneId}`;
  await keepAsWritten(projectId, sceneId);
}

/** What a run did, in one sentence for the artist. */
export function settledText(result: Settled): string {
  const list = (numbers: number[]): string => (numbers.length > 8 ? `${numbers.slice(0, 8).join(', ')}…` : numbers.join(', '));
  const parts = [
    result.read ? `${env.BOT_NAME} read ${result.read} script${result.read === 1 ? '' : 's'}` : 'Every script was already read and ready',
    result.fixed.length ? `corrected scene${result.fixed.length === 1 ? '' : 's'} ${list(result.fixed)}` : '',
    result.split.length ? `split ${result.split.map((item) => `scene ${item.number} into ${item.parts}`).slice(0, 6).join(', ')}` : '',
  ].filter(Boolean);
  const text = `${parts.join(', ')}.`;
  const needs = result.needs.length ? ` Scene${result.needs.length === 1 ? '' : 's'} ${list(result.needs.map((item) => item.number))} still need${result.needs.length === 1 ? 's' : ''} you: open ${result.needs.length === 1 ? 'it' : 'them'} and press Generate to see why.` : '';
  const unread = result.unread.length ? ` Scene${result.unread.length === 1 ? '' : 's'} ${list(result.unread)} could not be read just now.` : '';
  return text + needs + unread;
}

