/**
 * The first frame is looked at before any video is paid for.
 *
 * The video is filmed FROM the first frame, so a wrong face, a wrong outfit or an invented earring in it
 * is wrong for the whole shot. Making the frame costs a few tokens and seconds; filming costs the rest of
 * the take. (Measured on the platform's finished takes: a cast member who does not look like themselves, or
 * wears the wrong clothes, was the most common serious problem, and all of it was already in the frame.)
 *
 *   checked   against the person's own real photos, the wardrobe, the script, and whether it passes for a photograph
 *   remade    from the same real photos with what was wrong said plainly (never from the faulty frame)
 *   refused   when even the best try is not clearly them, or looks generated: the take stops there and nothing
 *             is charged (a face that is only "close" in the frame comes out worse once it moves and sings)
 *
 * The checking and the extra frames are on the platform. If the AI does not answer, filming goes on.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import { logger } from '../utils/logger.js';
import { parse, photoBlock } from './director.js';
import type { TakeSpec } from './types.js';

/** Frames made for one take at most (the first one included). */
export const MAX_FRAMES = 3;
/** What a refused take's error starts with: generating again draws a new frame, Resume films this one. */
export const FRAME_REFUSED = 'The first frame does not look like';

const score = z.number().describe('0-10. 8 = right, 6 = small differences, 3 = clearly wrong.');
export const FrameSchema = z.object({
  person: score.describe('0-10: would their own family say this is them? Judge face shape and fullness, age, nose, lips, eyes, skin tone, hairline, haircut and hair height, beard, and their build (weight, shoulders, height against others). With several people, the WORST match. When the script itself keeps the face out (hands, a back, a silhouette, a far figure), judge only what shows: build, skin tone, hair; never mark it down for the hidden face. But when the script shows the person and their head or face is cut off by the edge of the picture, or missing: 0. 10 when nobody from the cast is in the photos.'),
  wardrobe: score.describe('0-10: garments, colours, materials and accessories as written, nothing missing, nothing added (earrings, earpieces, hats). 10 when no wardrobe is written.'),
  real: score.describe('0-10: passes for a photograph of real people in a real place: skin with pores, correct hands and limbs, natural body proportions (head size against the body, limb length, neck), physically possible objects and light. 3 = looks generated, waxy, cartoonish or rendered.'),
  scene: score.describe('0-10: shows the place, the people and the start of the action in the script; the right number of people; nothing important missing or invented.'),
  problems: z.array(z.string()).max(5).describe('What is wrong, a few plain words each, for the artist. Empty when nothing is.'),
  correction: z.string().describe('For the next attempt: what to show instead, positive and concrete ("fuller rounder face, short even low cut, full short beard, age about 45; no earring"). At most 60 words. Empty when every score is 7 or more.'),
});
export type FrameVerdict = z.infer<typeof FrameSchema>;

const ROLE =
  'You check the first frame of a music-video shot before the expensive filming starts. The whole shot is animated from this frame, so what is wrong in it stays wrong. ' +
  'Compare it with the real photos of each person, strictly: image models make people younger, slimmer, smoother and more fashionable than they are, change the haircut, drop the beard, and add earrings. ' +
  'Do not judge a difference in expression, pose, light or camera angle as a different person.';

/** Pure: good enough to film from. */
export const frameHolds = (verdict: FrameVerdict, drawn = false): boolean => verdict.person >= 7 && verdict.wardrobe >= 6 && verdict.scene >= 6 && (drawn || verdict.real >= 7);
/** Pure: how good a frame is against another of the same shot (the face counts most). */
export const frameRank = (verdict: FrameVerdict): number => verdict.person * 3 + verdict.wardrobe * 2 + verdict.real * 2 + verdict.scene;
/** Pure: plainly somebody else. */
export const strangerInFrame = (verdict: FrameVerdict): boolean => verdict.person <= 4;
/**
 * Pure: worth filming on the artist's tokens. Clearly them (7+: a 6 is "close", and close gets worse once the face
 * moves and sings) and not looking generated (a drawn video is meant to look drawn).
 */
export const frameFilmable = (verdict: FrameVerdict, drawn = false): boolean => verdict.person >= 7 && (drawn || verdict.real >= 6);

/** Looks at one frame. Null when the AI does not answer (the take then goes on as before). */
export async function checkFrame(file: string, spec: TakeSpec, people: { name: string; keys: string[] }[]): Promise<FrameVerdict | null> {
  try {
    const frame = await frameBlock(file);
    const content: Anthropic.Beta.BetaContentBlockParam[] = [{ type: 'text', text: 'The first frame:' }, frame];
    for (const person of people.slice(0, 3)) {
      const photos = (await Promise.all(person.keys.slice(0, people.length > 1 ? 2 : 3).map((key) => photoBlock(key).catch(() => null)))).filter((block): block is NonNullable<typeof block> => Boolean(block));
      if (photos.length) content.push({ type: 'text', text: `Real photos of ${person.name} (the clothes in them are not the costume):` }, ...photos);
    }
    content.push({
      type: 'text',
      text: [
        `<script>${(spec.prompt || spec.description).slice(0, 1400)}</script>`,
        spec.wardrobe ? `<wardrobe>${spec.wardrobe.slice(0, 500)}</wardrobe>` : '',
        spec.venue ? `<place>${spec.venue.slice(0, 320)}</place>` : '',
        spec.lipSync ? '<note>The person is singing to the camera: the face must be large, uncovered and turned to it.</note>' : '',
        spec.visual && spec.visual !== 'human' ? `<note>The video is drawn (${spec.visual}): judge "person" by whether the character is recognisably them, and give "real" 10.</note>` : '',
        'Only the start of the action can be in a first frame: do not mark it down for what happens later in the shot.',
      ].filter(Boolean).join('\n'),
    });
    const { data } = await parse('music-video', FrameSchema, ROLE, content, { effort: 'low' });
    return data;
  } catch (error) {
    logger.warn({ err: error }, 'first frame not checked; filming goes on');
    return null;
  }
}

async function frameBlock(file: string): Promise<Anthropic.Beta.BetaImageBlockParam> {
  const small = `${file}.check.jpg`;
  await ffmpeg(['-y', '-i', file, '-vf', "scale='min(1568,iw)':'min(1568,ih)':force_original_aspect_ratio=decrease", '-frames:v', '1', '-q:v', '3', small]);
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: (await readFile(small)).toString('base64') } };
}

/** One attempt: the picture's path and what the check said. */
export interface Attempt {
  file: string;
  verdict: FrameVerdict | null;
}

/**
 * Makes, checks and remakes the frame. `draw` makes attempt n (0 = the first) with the corrections so far;
 * `look` checks it. Returns the best attempt and how many were made.
 */
export async function bestFrame(options: { draw: (attempt: number, corrections: string) => Promise<string>; look: (file: string) => Promise<FrameVerdict | null>; drawn?: boolean; stopped?: (error: unknown) => boolean }): Promise<Attempt & { made: number }> {
  let best: Attempt | null = null;
  const corrections: string[] = [];
  let made = 0;
  for (let attempt = 0; attempt < MAX_FRAMES; attempt += 1) {
    let file: string;
    try {
      file = await options.draw(attempt, corrections.slice(-2).join(' '));
    } catch (error) {
      // The first frame's failure is the take's; a remake's only means the best one so far is used.
      if (!best || options.stopped?.(error)) throw error;
      logger.warn({ err: error }, 'first frame not remade; using the best one so far');
      break;
    }
    made += 1;
    const verdict = await options.look(file);
    if (!verdict) return best ? { ...best, made } : { file, verdict: null, made };
    if (!best?.verdict || frameRank(verdict) > frameRank(best.verdict)) best = { file, verdict };
    if (frameHolds(verdict, options.drawn)) break;
    if (verdict.correction.trim()) corrections.push(verdict.correction.trim().slice(0, 400));
  }
  return { ...best!, made };
}

/* ------------------------------------------------------------------------------------------------
 * The filmed clip, before it is lip-synced and before anything is charged. Shots of the cast are filmed
 * straight from their real pictures, so there is no first frame to check: the video itself is checked.
 * A refused clip is not used, not lip-synced and not charged (failed takes are free), and is not kept
 * for a retry: generating again films a new one.
 * ---------------------------------------------------------------------------------------------- */

export const FILM_REFUSED = 'The filmed video was not used:';

export const FilmSchema = z.object({
  person: score.describe('0-10 for the WORST frame: would their own family say this is them? Face shape and fullness, age, nose, lips, eyes, skin tone, hairline, haircut, beard. With several people, the worst match. 10 when nobody from the cast is in the photos; when the script keeps the face out, judge only what shows.'),
  build: score.describe('0-10 for the WORST frame: their real body as in the photos: weight, shoulders, height, head size against the body, limb and neck length. 3 = clearly another body or wrong proportions.'),
  real: score.describe('0-10: passes for real camera footage of real people: skin with pores, correct hands and limbs, natural movement. 3 = cartoonish, waxy, doll-like, rendered.'),
  facesAway: z.boolean().describe('true when in ANY frame the main performer has their back to the camera, is seen from behind, faces away, or turns their face beyond a side profile.'),
  problems: z.array(z.string()).max(4).describe('What is wrong, a few plain words each, for the artist. Empty when nothing is.'),
});
export type FilmVerdict = z.infer<typeof FilmSchema>;

const FILM_ROLE =
  'You check a finished music-video clip before it is lip-synced and delivered. Compare the people in the frames with their real photos, strictly: video models make people younger, slimmer and smoother, change the body and drift the face as they move. ' +
  'Do not judge expression, pose, light or camera angle as a different person.';

/** Pure: why the clip is not used (null: it is used). */
export function filmFault(verdict: FilmVerdict, options: { mustFace: boolean; drawn?: boolean }): string | null {
  if (options.mustFace && verdict.facesAway) return 'the artist turns away from the camera';
  if (verdict.person <= 5) return `the face does not look like them (${verdict.person}/10)`;
  if (verdict.build <= 4) return `the body does not match theirs (${verdict.build}/10)`;
  if (!options.drawn && verdict.real <= 4) return `it looks generated (${verdict.real}/10)`;
  return null;
}

/** Looks at four frames of the clip. Null when the AI does not answer (the take then goes on). */
export async function checkFilmed(video: string, spec: TakeSpec, people: { name: string; keys: string[] }[], dir: string): Promise<FilmVerdict | null> {
  try {
    const { durationSec } = await probe(video);
    const content: Anthropic.Beta.BetaContentBlockParam[] = [{ type: 'text', text: 'Frames from the filmed clip, in time order:' }];
    for (const [index, at] of [0.12, 0.38, 0.64, 0.9].entries()) {
      const file = join(dir, `filmed-${index}.jpg`);
      await ffmpeg(['-y', '-ss', (Math.max(0, durationSec) * at).toFixed(2), '-i', video, '-frames:v', '1', '-vf', "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', file]);
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: (await readFile(file)).toString('base64') } });
    }
    for (const person of people.slice(0, 3)) {
      const photos = (await Promise.all(person.keys.slice(0, people.length > 1 ? 2 : 3).map((key) => photoBlock(key).catch(() => null)))).filter((block): block is NonNullable<typeof block> => Boolean(block));
      if (photos.length) content.push({ type: 'text', text: `Real photos of ${person.name}:` }, ...photos);
    }
    content.push({
      type: 'text',
      text: [
        `<script>${(spec.prompt || spec.description).slice(0, 1400)}</script>`,
        spec.lipSync ? '<note>The person sings to the camera the whole shot: the face must stay turned to it.</note>' : '',
        spec.visual && spec.visual !== 'human' ? `<note>The video is drawn (${spec.visual}): judge "person" by whether the character is recognisably them, and give "real" 10.</note>` : '',
      ].filter(Boolean).join('\n'),
    });
    const { data } = await parse('music-video', FilmSchema, FILM_ROLE, content, { effort: 'low' });
    return data;
  } catch (error) {
    logger.warn({ err: error }, 'filmed clip not checked; the take goes on');
    return null;
  }
}
