/**
 * The script loop: before a scene can be filmed, the director reads its script, scores it, corrects it and
 * reads it AGAIN, until it is ready (or says plainly what is still wrong). Video tokens are only spent on
 * scripts that came out of this loop.
 *
 *   scored     realism     would the movement, the gestures and the background pass for real footage?
 *              onStory     does it show this moment of the story and the words under it?
 *              attention   does it hold the eye from the first frame?
 *              premium     would a viewer believe a top director and a big budget made it?
 *              filmable    will a video engine film exactly this in one shot?
 *   moments    a script with several moments is broken into one scene per moment (director.ts splitScene):
 *              the same cast, wardrobe, place, light, venue and props; the parts then go through the loop too
 *   rounds     up to MAX_ROUNDS; every rewrite is read again, never trusted blind
 *
 * Works on scenes in memory (no database): the storyboard runs it before anything is saved, and
 * scriptReady.ts runs it on saved scenes.
 */
import { z } from 'zod';
import { parse } from '../studio/director.js';
import { logger } from '../utils/logger.js';
import { splitScene, type DirectorContext } from './director.js';
import { MAX_PARTS, type ScriptIssue, type ScriptScores } from './shotSplit.js';

/** Scores at or above this (0-10) pass. */
export const PASS = 7;
export const MAX_ROUNDS = 3;
/** Scripts read per call, and calls at a time. */
const GROUP = 5;
const PARALLEL = 3;
/** The shortest a scene may be when its time is shared between parts. */
export const MIN_PART_SECONDS = 3;

/** Pure: how many scenes a script of this length may become (two at least: two moments never fit one shot). */
export const partsThatFit = (seconds: number): number => Math.max(2, Math.floor((seconds + 0.05) / MIN_PART_SECONDS));
/** Pure: what one shot of this length can hold, said to the writer and the reader in the same words. */
export const whatFits = (seconds: number): string =>
  seconds < 4.5
    ? 'one small physical action already under way in the first frame, one gesture inside it, one simple camera move; no arriving first, no second action after it'
    : seconds < 7
      ? 'one action and the reaction it causes, one camera move'
      : 'one action from its start to its end with the reaction it causes, one camera move';

export interface LoopScene {
  kind: 'INTRO' | 'STORY' | 'OUTRO';
  title: string;
  subtitle: string;
  description: string;
  prompt: string;
  shot: string;
  transition: string;
  durationSec: number;
  characterIds: string[];
  costume: string;
  location: string;
  timeOfDay: string;
  lyric: string;
  lipSync: boolean;
  mode: string | null;
  emotion?: string | null | undefined;
  intensity?: number | null | undefined;
  /** The venue and props picked for the scene, described (kept in every part). */
  set?: string | undefined;
  /** The looks picked for the people in it, spelled out (the wardrobe text only names them). */
  worn?: string | undefined;
  /** What the artist's picks add to this scene: the change made to the place, the light (ideasPlan.ts). */
  setting?: { touch?: string; light?: string } | null | undefined;
  /** The artist chose to film this script as one shot: never split it. */
  keepWhole?: boolean | undefined;
}

export interface LoopResult {
  /** READY: passed. FIX: still not right after the last round (the issues say why). UNREAD: the AI did not answer. */
  verdict: 'READY' | 'FIX' | 'UNREAD';
  scores: ScriptScores | null;
  /** What the first reading found (each one corrected when the verdict is READY). */
  found: ScriptIssue[];
  /** What is still wrong (verdict FIX). */
  left: ScriptIssue[];
  /** Two or more: the script holds several moments and could not be split here. */
  moments: string[];
  rounds: number;
  rewritten: boolean;
}

/** One scene in the loop: the index it came from, its current text, and how it did. */
export interface LoopItem<T extends LoopScene> {
  from: number;
  scene: T;
  result: LoopResult;
  /** 1-based part number when the original was split. */
  part?: number | undefined;
  /** No room to split it: it is being rewritten as its one strongest moment. */
  whole?: boolean | undefined;
}

const Score = z.number().describe('0-10: 7 = good enough to pay for, 9 = excellent, 4 = would waste the tokens. Be strict.');
export const ReviewSchema = z.object({
  scenes: z.array(
    z.object({
      index: z.number().int().describe('The N number of the script'),
      moments: z.array(z.string()).max(8).describe('Every separate moment the script asks for, in order, a few words each (a new action, place, time or story beat one continuous shot cannot show). Exactly one when one shot films it all.'),
      realism: Score,
      onStory: Score,
      attention: Score,
      premium: Score,
      filmable: Score,
      issues: z
        .array(
          z.object({
            area: z.enum(['REALISM', 'STORY', 'ATTENTION', 'EXPENSIVE', 'FILMABLE', 'CONTINUITY']),
            problem: z.string().describe('What is wrong, quoting the words. Plain language for the artist.'),
            why: z.string().describe('What the viewer would see instead.'),
            fix: z.string().describe('The concrete change that puts it right.'),
          }),
        )
        .max(5)
        .describe('Only real problems (anything that pulls a score under 7). Empty when the script passes.'),
      description: z.string().describe('The description with every fix made, 1-2 plain sentences. Empty when nothing has to change.'),
      prompt: z.string().describe('The shot prompt with every fix made. Empty when nothing has to change.'),
    }),
  ),
});
export type Review = z.infer<typeof ReviewSchema>['scenes'][number];

export const ROLE =
  'You are the script supervisor and first assistant director of a music video whose every shot is filmed by an AI video engine: ONE continuous shot per script, 3-10 s, no cuts. Filming is expensive. ' +
  'You read each script before any money is spent, score it, and rewrite it until a viewer would swear it is real footage of real people and cannot look away. Judge strictly: a script that is merely fine scores 6.\n' +
  'REALISM (extreme, also when the look is glossy: glamour lives in the clothes, the set and the light, never in how people move): the action is something a real person would do with a cause and real weight ' +
  '(they reach, grip, lean, step, put something down); one small specific human gesture of THIS person at THIS moment (a thumb rubbing a ring, a breath before speaking, a collar pulled straight, a look that breaks away), not a generic pose, stare, glide, twirl or slow walk to camera; ' +
  'real-time speed unless the artist asked for slow motion; a background that is alive in its own right and named concretely (who is there, what they are busy with, what the wind or the machines move), never an empty or frozen set, never extras staring at the lens, unless the story needs the person alone; light from a source that exists in the place; ' +
  'nothing floating, glowing, hazy, shimmering, perfectly symmetrical or "cinematic". ' +
  'STORY: it shows this moment of the artist\'s story and what the words under it are about, it follows from the scene before and leads to the scene after, and adds nothing the artist\'s vision does not hold. ' +
  'ATTENTION: something is already happening in the first frame, with a tension, a question or a feeling that makes a viewer stay to the end; the opening scene must stop a scroll within one second; two neighbouring scenes never look alike. ' +
  'EXPENSIVE (score it in `premium`): a viewer believes a top director and a big budget made it, and one image in it is worth a screenshot: a daring, deliberate frame or camera path (through a doorway, off a car bonnet, low across wet ground, around them as the light hits), ' +
  'layers from a close foreground element to a living far background, real light that sculpts the people and catches metal, skin, fabric or water, wardrobe named by its material and worn well. With look="glossy" money may show in one or two things already in the scene or its wardrobe, seen plainly in the light that is there; gleaming surfaces everywhere, posing and perfect styling read as an advert: lower `realism` for them and take them out. ' +
  'Where the story is poor, old or grieving (a grave, a bare ward) expensive means the frame, the light and the detail, NEVER luxury added to the place. It never costs realism, never adds a second action. Plain coverage (someone standing there, a flat shot against a wall) scores 5. ' +
  'FILMABLE: exactly one clear action, no bigger than what `fits` says for its seconds (count it out loud: a fly-through, a climb, a hug and a turn are four actions, not one; when it is too much, CUT actions in the rewrite, never reword them); a camera position that is physically possible; the number of people and who each is are plain; no time jump, flashback or second place inside the shot; no readable text, signs, numbers or screens; no fine hand work, fights or crowds doing one exact thing, no mirrors; children and animals do nothing precise; ' +
  'a lip-synced script keeps the singer\'s face to the camera, large, uncovered; the artist is absent where the story keeps them out. ' +
  'CONTINUITY: cast, wardrobe, place, time of day, venue and props exactly as given with the script; never change, add or drop them in a rewrite. Scripts with `same_place_elsewhere` are in a place the viewer has already seen: the same set, the same kind of people busy with the same sort of things, the same weather and light, from a fresh angle; a background that contradicts it is a CONTINUITY issue. ' +
  'What is given with the script (`where`, `light`, `wardrobe`, `venue_and_props`) was decided by the artist AFTER the script was written, so wherever the prompt or the description still plays in another place, hour, light or clothes, the given version wins: ' +
  'that is a CONTINUITY issue and scores `onStory` under 7. Rewrite both so the same story beat happens there, using what that place, that light and those clothes really have, and name them once.\n' +
  'A script holding more than one moment cannot be repaired by wording: list every moment in `moments` (it is then filmed as one scene per moment). When a script is marked one_shot_only, choose the single moment that carries the story best and write only that. ' +
  'Rewrite whenever any score is under 7, fixing every issue while keeping the artist\'s intent, people, place and story beat. Write the prompt like a camera operator describing real footage: the action, the gesture, the background life, the real light, the wardrobe in a few words, the camera move; present tense; ' +
  'no quality buzzwords; at most 600 characters when lip-synced and 800 otherwise (longer scripts get cut off by the engine). Never describe the features, skin or complexion of the cast: their photos decide that.';

const line = (text: string | null | undefined, max: number): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The whole video in brief: what every script is judged against. */
function videoBlock(context: DirectorContext, scenes: readonly LoopScene[]): string {
  const cast = context.characters.map((character) => `${character.name}${character.isArtist ? ' (the artist)' : ''}, ${character.role.toLowerCase().replace('_', ' ')}`).join('; ');
  const board = scenes.map((scene, index) => `N${index} [${scene.kind}] ${scene.durationSec}s ${line(scene.location, 60)}: ${line(scene.description, 170)}`).join('\n');
  return [
    `<video title="${line(context.title, 100)}" artist="${line(context.artist, 80)}" genre="${line(context.genre, 60)}" look="${context.look ?? 'natural'}" camera="${context.cameraEnergy ?? 'bold'}" style="${context.visualStyle ?? 'human'}">`,
    `<vision>${line(context.vision, 1500)}</vision>`,
    context.mood ? `<mood>${line(context.mood, 300)}</mood>` : '',
    context.place ? `<place>${line(context.place, 300)}</place>` : '',
    `<cast>${cast || 'none'}</cast>`,
    context.lessons?.length ? `<went_wrong_before>${context.lessons.map((lesson) => line(lesson, 200)).join(' | ')}</went_wrong_before>` : '',
    `<all_scenes>\n${board}\n</all_scenes>`,
    '</video>',
  ]
    .filter(Boolean)
    .join('\n');
}

const placeWords = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z0-9\u00c0-\u024f]{4,}/g) ?? []);
/** Pure: are two scenes in the same place? (The same venue, or locations that share most of their words.) */
export function samePlace(a: Pick<LoopScene, 'location' | 'set'>, b: Pick<LoopScene, 'location' | 'set'>): boolean {
  if (a.set && a.set === b.set) return true;
  const [one, two] = [placeWords(a.location), placeWords(b.location)];
  const small = Math.min(one.size, two.size);
  return small > 0 && [...one].filter((word) => two.has(word)).length / small >= 0.67;
}

/** What the nearest scenes in the same place show: what this one's background has to agree with. */
function elsewhere(board: readonly LoopScene[], index: number): string {
  const scene = board[index]!;
  return board
    .map((other, at) => ({ other, at }))
    .filter(({ other, at }) => at !== index && other.prompt.trim() && samePlace(scene, other))
    .sort((a, b) => Math.abs(a.at - index) - Math.abs(b.at - index))
    .slice(0, 2)
    .map(({ other, at }) => `N${at}: ${line(other.prompt, 450)}`)
    .join('\n');
}

function scriptBlock(context: DirectorContext, board: readonly LoopScene[], index: number, oneShot: boolean): string {
  const scene = board[index]!;
  const last = board.length - 1;
  const seen = elsewhere(board, index);
  const who = scene.characterIds.map((id) => context.characters.find((character) => character.id === id)?.name).filter(Boolean);
  return [
    `<script n="N${index}" seconds="${scene.durationSec}" fits="${whatFits(scene.durationSec)}" shot="${scene.shot}" lip_synced="${scene.lipSync}"${oneShot ? ' one_shot_only="true"' : ''}${index === 0 ? ' position="opens the video"' : index === last ? ' position="ends the video"' : ''}>`,
    `<description>${line(scene.description, 1000)}</description>`,
    `<prompt>${line(scene.prompt, 2000) || '(none yet)'}</prompt>`,
    `<in_the_shot>${who.length ? who.join(', ') : 'nobody from the cast'}</in_the_shot>`,
    scene.costume || scene.worn ? `<wardrobe>${line(scene.worn || scene.costume, 600)}</wardrobe>` : '',
    `<where>${[line(scene.location, 200), line(scene.timeOfDay, 40)].filter(Boolean).join(', ')}</where>`,
    scene.setting?.light ? `<light>${line(scene.setting.light, 160)}</light>` : '',
    scene.set ? `<venue_and_props>${line(scene.set, 600)}</venue_and_props>` : '',
    seen ? `<same_place_elsewhere>\n${seen}\n</same_place_elsewhere>` : '',
    scene.lyric ? `<words_under_it>${line(scene.lyric, 300)}</words_under_it>` : '',
    '</script>',
  ]
    .filter(Boolean)
    .join('\n');
}

/** One reading: every script in the group scored, and rewritten where it falls short. */
async function readScripts(video: string, scripts: string): Promise<Review[]> {
  const { data } = await parse('music-video', ReviewSchema, ROLE, [{ type: 'text', text: readingText(video, scripts) }], { cache: true });
  return data.scenes;
}
export const readingText = (video: string, scripts: string): string => `${video}\n\nRead these scripts and return one entry for each, in order:\n${scripts}`;

/** Runs `work` over the items, a few at a time. */
async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await work(next);
  }));
}

const scoresOf = (review: Review): ScriptScores => {
  const clamp = (value: number): number => Math.max(0, Math.min(10, Math.round(value * 10) / 10));
  return { realism: clamp(review.realism), onStory: clamp(review.onStory), attention: clamp(review.attention), premium: clamp(review.premium), filmable: clamp(review.filmable) };
};
/**
 * Pure: do these scores pass? After the last correction a 6 is taken where it only means "could be better":
 * a script corrected three times is not held back over taste. Filming something else, or off the story, still is.
 */
export const passes = (scores: ScriptScores, final = false): boolean =>
  Math.min(scores.realism, scores.onStory, scores.attention, scores.premium, scores.filmable) >= (final ? PASS - 1 : PASS);

/**
 * Pure: shares `total` seconds between parts in proportion to the length each asked for, none under
 * MIN_PART_SECONDS, so a split scene keeps its place on the song and the scenes after it stay on their words.
 */
export function shareSeconds(total: number, asked: readonly number[]): number[] {
  const count = asked.length;
  if (count === 0) return [];
  const room = Math.max(0, total - count * MIN_PART_SECONDS);
  const weight = asked.map((value) => Math.max(0.1, value));
  const sum = weight.reduce((a, b) => a + b, 0);
  const shares = weight.map((value) => Math.floor((MIN_PART_SECONDS + (room * value) / sum) * 100) / 100);
  // The rounding goes to the last part: the parts add up to exactly the scene's time.
  const target = Math.max(total, count * MIN_PART_SECONDS);
  shares[count - 1] = +(target - shares.slice(0, -1).reduce((a, b) => a + b, 0)).toFixed(2);
  return shares;
}

export interface LoopOptions {
  /** Only these scenes (indexes) are read; the others are context. Default: all. */
  only?: readonly number[] | undefined;
  /** How many scenes may be added by splitting (0 = never split: the moments are reported instead). */
  room: number;
  rounds?: number | undefined;
  /** The director's own scripts: with no room to split, keep the strongest moment (an artist's script is reported instead). */
  ownScripts?: boolean | undefined;
  /** The AI, replaceable in tests. */
  ai?: { read: typeof readScripts; split: typeof splitParts } | undefined;
  /** Progress, 0-1. */
  onProgress?: ((step: string, fraction: number) => Promise<void> | void) | undefined;
}

const unread = (): LoopResult => ({ verdict: 'UNREAD', scores: null, found: [], left: [], moments: [], rounds: 0, rewritten: false });

/** Reads, corrects, splits and re-reads. Returns the scenes in order (a split scene gives several items). */
export async function runScriptLoop<T extends LoopScene>(context: DirectorContext, scenes: readonly T[], options: LoopOptions): Promise<LoopItem<T>[]> {
  const rounds = options.rounds ?? MAX_ROUNDS;
  const ai = options.ai ?? { read: readScripts, split: splitParts };
  const chosen = new Set(options.only ?? scenes.map((_, index) => index));
  let board: LoopItem<T>[] = scenes.map((scene, from) => ({ from, scene: { ...scene }, result: unread() }));
  let pending = board.filter((item) => chosen.has(item.from));
  let room = Math.max(0, options.room);
  const total = pending.length;

  // One round more when the last one ended in a split: its parts are never left unread.
  for (let round = 1; pending.length && (round <= rounds || (round === rounds + 1 && pending.some((item) => item.part && item.result.verdict === 'UNREAD'))); round += 1) {
    await options.onProgress?.(
      round === 1 ? `Reading ${total} script${total === 1 ? '' : 's'}: realism, story, attention, one moment per scene…` : `Reading ${pending.length} corrected script${pending.length === 1 ? '' : 's'} again (round ${round})…`,
      (round - 1) / rounds,
    );
    const reviews = new Map<LoopItem<T>, Review>();
    const groups: LoopItem<T>[][] = [];
    for (let at = 0; at < pending.length; at += GROUP) groups.push(pending.slice(at, at + GROUP));
    const texts = board.map((item) => item.scene);
    const video = videoBlock(context, texts);
    let read = 0;
    await pool(groups, PARALLEL, async (group) => {
      const at = group.map((item) => board.indexOf(item));
      const scripts = group.map((item, offset) => scriptBlock(context, texts, at[offset]!, Boolean(item.scene.keepWhole || item.part || item.whole))).join('\n');
      try {
        for (const [offset, review] of (await ai.read(video, scripts)).entries()) {
          const item = group[at.indexOf(review.index) >= 0 ? at.indexOf(review.index) : offset];
          if (item && !reviews.has(item)) reviews.set(item, review);
        }
      } catch (error) {
        logger.warn({ err: error, scripts: group.length, round }, 'script loop: a group could not be read');
      }
      read += group.length;
      await options.onProgress?.(`Read ${read} of ${pending.length} scripts${round > 1 ? ` (round ${round})` : ''}…`, (round - 1 + read / pending.length) / rounds);
    });

    const again: LoopItem<T>[] = [];
    const splits: { item: LoopItem<T>; moments: string[] }[] = [];
    for (const item of pending) {
      const review = reviews.get(item);
      if (!review) continue; // Not read this round: keeps what the last round said (UNREAD when there was none).
      const scores = scoresOf(review);
      const moments = review.moments.map((moment) => line(moment, 120)).filter(Boolean);
      const issues: ScriptIssue[] = review.issues.map((issue) => ({ area: issue.area, problem: line(issue.problem, 300), why: line(issue.why, 300), fix: line(issue.fix, 300) }));
      const before = item.result;
      const several = moments.length >= 2 && !item.scene.keepWhole && !item.part && !item.whole;
      const ok = passes(scores, round >= rounds) && !several;
      item.result = { verdict: ok ? 'READY' : 'FIX', scores, found: before.rounds || before.found.length ? before.found : issues, left: ok ? [] : issues, moments: several ? moments : [], rounds: round, rewritten: before.rewritten };
      if (ok) continue;
      if (several && room > 0) {
        splits.push({ item, moments });
        continue;
      }
      if (several && !options.ownScripts) continue; // No room to split: reported with its moments, for the artist to decide.
      if (several) {
        item.whole = true;
        again.push(item);
        continue;
      }
      const prompt = review.prompt.trim().slice(0, 2000);
      const description = review.description.trim().slice(0, 1000);
      // The last round's rewrite would go out unread: only rewrites that get read again are taken.
      if ((prompt || description) && round < rounds) {
        if (prompt) item.scene.prompt = prompt;
        if (description) item.scene.description = description;
        item.result.rewritten = true;
        // Until the new text has been read itself, nothing is known about it.
        item.result.verdict = 'UNREAD';
        again.push(item);
      }
    }

    if (splits.length) {
      await options.onProgress?.(`Splitting ${splits.length} script${splits.length === 1 ? '' : 's'} into one scene per moment…`, round / rounds);
      const made = new Map<LoopItem<T>, LoopItem<T>[]>();
      await pool(splits, PARALLEL, async ({ item, moments }) => {
        // Claimed before the call, so parallel splits never overfill the board.
        const claim = Math.min(room, MAX_PARTS - 1, moments.length - 1, partsThatFit(item.scene.durationSec) - 1);
        const alone = (): void => {
          if (!options.ownScripts) return;
          item.whole = true;
          again.push(item);
        };
        if (claim < 1) return alone();
        room -= claim;
        const parts = await ai.split(context, item.scene, claim + 1, moments).catch((error: unknown) => {
          logger.warn({ err: error }, 'script loop: a split failed');
          return [] as T[];
        });
        room += claim - Math.max(0, parts.length - 1);
        if (parts.length >= 2) {
          const found: ScriptIssue[] = [{ area: 'FILMABLE', problem: `It held ${moments.length} moments: ${moments.join('; ')}.`, why: 'One shot can only film one: the rest would be squeezed or skipped.', fix: `Split into ${parts.length} scenes, with the same cast, wardrobe, place and light.${parts.length < moments.length ? ` Its ${item.scene.durationSec} seconds have room for ${parts.length}, so the closest moments were joined or the weakest left out: make the scene longer to show them all.` : ''}` }];
          made.set(item, parts.map((scene, index) => ({ from: item.from, scene, part: index + 1, result: { ...unread(), found } })));
        } else alone();
      });
      if (made.size) {
        board = board.flatMap((item) => made.get(item) ?? [item]);
        for (const parts of made.values()) again.push(...parts);
      }
    }
    pending = again;
  }
  // Rewritten or split in the last round and not read since: said so, never passed off as checked.
  return board;
}

/** One scene per moment, every part keeping the scene's cast, wardrobe, place, light, venue and props. */
/**
 * Pure: one part per moment, straight from the reader's moments, when the director would not split it. Each part
 * keeps the scene's cast, wardrobe, place, light, venue and props; its words are read and corrected by the loop
 * like any other script (never filmed unread). More moments than room: the last part holds the rest.
 */
export function partsFromMoments<T extends LoopScene>(scene: T, moments: readonly string[], max: number): T[] {
  const count = Math.min(Math.max(0, max), moments.length);
  if (count < 2) return [];
  const chosen = moments.slice(0, count).map((moment) => moment.trim().replace(/\.$/, ''));
  if (moments.length > count) chosen[count - 1] = moments.slice(count - 1).map((moment) => moment.trim().replace(/\.$/, '')).join(', then ');
  const seconds = shareSeconds(scene.durationSec, chosen.map(() => scene.durationSec / count));
  const last = count - 1;
  const place = [scene.location, scene.timeOfDay].map((value) => value?.trim()).filter(Boolean).join(', ');
  return chosen.map((moment, index) => ({
    ...scene,
    kind: scene.kind === 'INTRO' ? (index === 0 ? 'INTRO' : 'STORY') : scene.kind === 'OUTRO' ? (index === last ? 'OUTRO' : 'STORY') : 'STORY',
    title: `${scene.title || 'Scene'} · ${index + 1}`.slice(0, 80),
    description: moment.slice(0, 1000),
    prompt: `${moment}.${place ? ` At ${place}.` : ''}${scene.costume?.trim() ? ` Wardrobe: ${scene.costume.trim()}.` : ''}`.slice(0, 2000),
    durationSec: seconds[index]!,
    transition: scene.transition,
  }));
}

export async function splitParts<T extends LoopScene>(context: DirectorContext, scene: T, max: number, moments: readonly string[] = []): Promise<T[]> {
  const result = await splitScene(context, {
    kind: scene.kind,
    description: scene.description,
    prompt: scene.prompt.trim() || scene.description,
    durationSec: scene.durationSec,
    characterIds: scene.characterIds,
    costume: scene.costume,
    location: scene.location,
    timeOfDay: scene.timeOfDay,
    lyric: scene.lyric,
    mode: scene.mode,
    lipSync: scene.lipSync,
    set: scene.set ?? null,
    maxParts: max,
    fits: whatFits(Math.max(MIN_PART_SECONDS, scene.durationSec / max)),
    moments: [...moments],
  }).catch((error: unknown) => {
    logger.warn({ err: error }, 'scene split: the director did not answer; split by the moments found');
    return null;
  });
  // The reader found the moments: the scene is split whatever the second opinion says.
  if (!result || result.verdict !== 'SPLIT' || result.parts.length < 2) return partsFromMoments(scene, moments, max);
  const parts = result.parts;
  const seconds = shareSeconds(scene.durationSec, parts.map((part) => part.durationSec));
  const last = parts.length - 1;
  return parts.map((part, index) => ({
    ...scene,
    kind: scene.kind === 'INTRO' ? (index === 0 ? 'INTRO' : 'STORY') : scene.kind === 'OUTRO' ? (index === last ? 'OUTRO' : 'STORY') : 'STORY',
    title: part.title.slice(0, 80),
    subtitle: part.subtitle.slice(0, 120),
    description: part.description.slice(0, 1000),
    prompt: part.prompt.slice(0, 2000),
    shot: part.shot,
    transition: index === last ? scene.transition : part.transition,
    durationSec: seconds[index]!,
    characterIds: part.characterIds,
    lyric: part.lyric.slice(0, 300),
    lipSync: part.lipSync,
    mode: part.lipSync ? 'PERFORMANCE' : part.characterIds.length ? 'NARRATIVE' : 'BROLL',
    emotion: part.lipSync ? part.emotion : null,
    intensity: part.intensity,
    // Wardrobe, place, time of day, venue and props are the scene's own (spread above), never the model's.
  }));
}
