/**
 * The YouTube film writer: one film's script from the show (niche, kind, look, cast, length,
 * language) and what the show already published (so ideas never repeat). Returns the title,
 * description, tags, a thumbnail idea, a soundtrack cue and the scenes, each one a filmable
 * shot with its narration, held to the film length.
 */
import { z } from 'zod';
import { budgetTable, speechNeed, SPEECH_TAIL, splitLongLines, trimSpeech, WORDS_PER_SECOND } from '../media/speechFit.js';
import { parse } from '../studio/director.js';
import { logger } from '../utils/logger.js';
import { FILM_KINDS, MOODS, type FilmKind, type Mood } from './catalog.js';

export interface ShowCharacter {
  name: string;
  description: string;
}

export interface WriterShow {
  name: string;
  niche: string;
  filmKind: FilmKind;
  visualStyle: string;
  mood: Mood;
  format: '16:9' | '9:16';
  language: string;
  audience: string;
  notes: string;
  characters: ShowCharacter[];
}

const sceneSchema = z.object({
  seconds: z.number().int().describe('5 or 10'),
  visual: z.string().describe('One concrete, filmable shot: who, where, doing what, the light and the lens. No text, logos or captions in the picture.'),
  camera: z.string().describe('The camera move, e.g. "slow push-in", "low-angle tracking shot", "aerial descent", "handheld follow"'),
  characters: z.array(z.string()).describe('Names (from the cast) who appear in this shot; empty for none'),
  narration: z.string().describe(`What the narrator says over this shot, or empty. It must be said within the shot: ${budgetTable([5, 10])}`),
});

export const filmScriptSchema = z.object({
  title: z.string().describe('The YouTube title: curiosity-driven, honest, at most 70 characters, no clickbait lies, no emoji'),
  description: z.string().describe('The YouTube description: 2-4 short paragraphs, then 3-5 hashtags on the last line'),
  tags: z.array(z.string()).describe('8-15 search tags'),
  thumbnail: z.object({
    prompt: z.string().describe('A striking photographic thumbnail image: one subject, big emotion or contrast, clean background, no text'),
    text: z.string().describe('2-4 punchy words to print on the thumbnail'),
  }),
  soundtrack: z.string().describe('The score in one line: instruments, tempo, how it builds'),
  scenes: z.array(sceneSchema),
});
export type FilmScript = z.infer<typeof filmScriptSchema>;
export type FilmScene = FilmScript['scenes'][number];

const SYSTEM =
  'You write cinematic films for a YouTube channel. Each film must hold attention from the first second: open on the strongest image and a hook line, ' +
  'escalate, and land a payoff or ending in the last scene. Every scene is a single filmable shot (5 or 10 seconds) described concretely so a video model can film it: ' +
  'subject, place, action, light, lens. Never ask for text, captions, logos or watermarks inside the picture. Keep named characters consistent with their descriptions. ' +
  `Narration is natural, spoken English unless another language is given, and fits the scene it sits on (${budgetTable([5, 10])}); a longer thought carries on over the next shot, never crammed into one. ` +
  'The scene seconds MUST add up to the requested length (within 5 seconds). Titles are honest: the film must deliver what the title promises. ' +
  'Never copy an existing film, show, character or brand; never depict real living people.';

/** A film shot is filmed in one generation: 5 or 10 s. */
const SHOT_MAX = 10;
const needOf = (scene: Pick<FilmScene, 'narration'>): number => speechNeed(scene.narration);
const snap = (scene: FilmScene): FilmScene => ({ ...scene, seconds: scene.seconds >= 8 || needOf(scene) > 5 ? 10 : 5 });

/**
 * Holds the scenes to 5 or 10 s and the total to the film length, WITHOUT cutting the narration:
 *
 *   1. narration too long for one 10 s shot is spread over consecutive shots (split at its
 *      sentences / clauses; the next shot continues the moment), and a shot whose narration
 *      needs more than 5 s is 10 s
 *   2. over the length: 10 s shots with ≤ 5 s of narration become 5 s, then silent shots go (from
 *      the end, never the first); under it: 5 s shots become 10 s
 *
 * Narration that alone needs more than the film comes back in `problems` (never cut silently).
 */
export function fitFilmScenes(scenes: FilmScene[], lengthSeconds: number): { scenes: FilmScene[]; problems: string[] } {
  const { items } = splitLongLines(
    scenes.filter((scene) => scene.visual.trim()),
    {
      line: (scene) => scene.narration,
      maxSpeech: () => SHOT_MAX - SPEECH_TAIL,
      piece: (scene, narration, index) => ({
        ...scene,
        narration,
        ...(index > 0 ? { visual: `Continuing the same moment (same place, people and light), a new angle: ${scene.visual}`.slice(0, 1200) } : {}),
      }),
    },
  );
  const out = items.map(snap);
  const total = (): number => out.reduce((sum, scene) => sum + scene.seconds, 0);
  for (let index = out.length - 1; index >= 0 && total() > lengthSeconds + 4; index -= 1) {
    if (out[index]!.seconds === 10 && needOf(out[index]!) <= 5) out[index] = { ...out[index]!, seconds: 5 };
  }
  for (let index = out.length - 1; index >= 1 && total() > lengthSeconds + 4; index -= 1) {
    if (!out[index]!.narration.trim()) out.splice(index, 1);
  }
  for (let index = 0; total() < lengthSeconds - 4 && index < out.length * 2; index += 1) {
    const scene = out[index % out.length]!;
    if (scene.seconds === 5) scene.seconds = 10;
  }
  const problems: string[] = [];
  if (total() > lengthSeconds + 4) {
    const over = total() - lengthSeconds;
    problems.push(`Said in time, the narration needs about ${total()} s of shots but this film is ${lengthSeconds} s: cut about ${Math.max(1, Math.ceil(over * WORDS_PER_SECOND))} words of narration.`);
  }
  return { scenes: out, problems };
}

/**
 * The director's own draft held to the film whatever happens: fitted, and when the narration
 * still cannot fit, the longest lines lose their last sentence (logged) until it does.
 */
export function fitScenes(scenes: FilmScene[], lengthSeconds: number): FilmScene[] {
  let current = scenes;
  for (let guard = 0; guard < 80; guard += 1) {
    const fitted = fitFilmScenes(current, lengthSeconds);
    if (!fitted.problems.length) return fitted.scenes;
    const list = fitted.scenes;
    const longest = list.reduce((best, scene, index) => (needOf(scene) > needOf(list[best]!) ? index : best), 0);
    const narration = list[longest]!.narration.trim();
    if (!narration) return fitted.scenes;
    if (guard === 0) logger.warn({ problems: fitted.problems }, 'film narration trimmed to fit the film');
    const shorter = trimSpeech(narration, Math.max(1, needOf(list[longest]!) - SPEECH_TAIL - 2));
    current = list.map((scene, index) => (index === longest ? { ...scene, narration: shorter === narration ? '' : shorter } : scene));
  }
  return fitFilmScenes(current, lengthSeconds).scenes;
}

export async function writeFilm(input: { show: WriterShow; lengthSeconds: number; idea: string; earlierTitles: string[] }): Promise<FilmScript & { engine: string }> {
  const { show } = input;
  const kind = FILM_KINDS[show.filmKind];
  const brief = [
    `Channel / show: ${show.name}. Niche: ${show.niche}.`,
    `Kind of film: ${kind.label}. ${kind.brief}`,
    `Look: ${show.visualStyle === 'human' ? 'photoreal live action, natural light, real textures' : show.visualStyle}. Frame: ${show.format === '9:16' ? 'vertical 9:16 (YouTube Shorts)' : 'widescreen 16:9'}.`,
    `Score mood: ${MOODS[show.mood].label}.`,
    `Length: ${input.lengthSeconds} seconds in total (about ${Math.max(1, Math.round(input.lengthSeconds / 7))} scenes).`,
    `Language of the narration, title and description: ${show.language}.`,
    show.audience ? `Audience: ${show.audience}.` : '',
    show.characters.length ? `Recurring cast (keep them exactly like this):\n${show.characters.map((person) => `- ${person.name}: ${person.description}`).join('\n')}` : 'No recurring cast: invent the people this story needs, described consistently.',
    show.notes ? `The channel's own notes: ${show.notes}` : '',
    input.idea ? `This episode's idea: ${input.idea}` : 'Pick a fresh, specific idea for this episode that suits the niche and would make people click.',
    input.earlierTitles.length ? `Already made (never repeat these ideas):\n${input.earlierTitles.map((title) => `- ${title}`).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  let { data, engine } = await parse('youtube', filmScriptSchema, SYSTEM, [{ type: 'text', text: brief }]);
  // One repair round when the narration can't be said in the film's shots.
  const problems = fitFilmScenes(data.scenes, input.lengthSeconds).problems;
  if (problems.length) {
    const retry = await parse('youtube', filmScriptSchema, SYSTEM, [
      { type: 'text', text: brief },
      { type: 'text', text: `Your previous draft:\n${JSON.stringify(data)}` },
      { type: 'text', text: `It cannot be made as written: ${problems.join(' ')} Rewrite it with tighter narration (same story); every line sayable in its own shot.` },
    ]);
    if (fitFilmScenes(retry.data.scenes, input.lengthSeconds).problems.length <= problems.length) ({ data, engine } = retry);
  }
  return {
    ...data,
    title: data.title.trim().slice(0, 100),
    tags: data.tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 15),
    thumbnail: { prompt: data.thumbnail.prompt, text: data.thumbnail.text.trim().split(/\s+/).slice(0, 5).join(' ') },
    scenes: fitScenes(data.scenes, input.lengthSeconds),
    engine,
  };
}
