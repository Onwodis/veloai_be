/**
 * Vibe capture: a cast member records themselves moving to the whole song, full body, on an emailed
 * link (the same machinery as the lip-sync capture, capture.ts, with kind VIBE), part by part. The
 * page reads their body in the browser (MediaPipe Pose: where the hips, head and wrists are ~10 times
 * a second, plus body proportions from its 3D landmarks); nothing but numbers leaves the device
 * beside the recording itself.
 *
 *   each part   checked on the spot: duration, body in frame (head to feet), really moving with the
 *               music (speed in torso lengths a second, bounces, sway, arms), one person, light;
 *               frames read by the director, who writes how they move in that part of the song
 *   the review  every part passed: the director watches the whole session and writes how this
 *               person moves (their signature moves), their body frame from the frames and the
 *               measured proportions, and a height (the one they typed always wins)
 *   approved    the character gets mv_characters.vibe (recordings copied to the character, each
 *               part's song span and offset, moves, body) and its attributes are updated
 *               (heightCm, build, signatureMoves), so every casting sheet and shot carries them
 *
 * In the shots (cast.ts → studio/service.ts → takes.ts): every shot with them gets how they move
 * at that moment of the song, and the body line; Seedance 2.x reference shots also get the slice of
 * their real recording at the shot's own song time as @Video1 (body movement and rhythm only: the
 * look still comes from the casting photos). Recorded on the project's mix, so a scene's mix time
 * is the recording's time; when the mix changes afterwards the clip is no longer used (text only).
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { env } from '../config/env.js';
import { ffmpeg } from '../media/ffmpeg.js';
import { copyObject } from '../services/storage.service.js';
import { parse, photoBlock } from '../studio/director.js';
import { json, sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';
import type { CaptureLine } from './capturePlan.js';
import type { CharacterAttributes } from './cast.js';

/* ------------------------------------------------------------------ the track */

/** Samples a part may carry (~10 a second; the longest part is 45 s). */
export const POSE_SAMPLES = 1200;

/**
 * The body read in the browser while a part was recorded. Positions are in units of the image
 * HEIGHT (x too, so both axes measure alike); `ts` is the torso's length in the image (shoulders to
 * hips), the yardstick for every movement. Proportions come from the 3D landmarks, as shares of the
 * body's height, and are 0 on samples where the whole body was not in frame.
 */
export interface PoseTrack {
  t: number[];
  /** 1: head to ankles in frame. */
  body: number[];
  /** 1: head to hips in frame. */
  upper: number[];
  hx: number[];
  hy: number[];
  nx: number[];
  ny: number[];
  ts: number[];
  /** Wrist height above the shoulders, in torso lengths (above: > 0). */
  lw: number[];
  rw: number[];
  /** The shoulder line's tilt, degrees. */
  tilt: number[];
  sw: number[];
  hw: number[];
  leg: number[];
  torso: number[];
  arm: number[];
}

const unit = z.array(z.number().min(0).max(1)).max(POSE_SAMPLES);
const position = z.array(z.number().min(-1).max(4)).max(POSE_SAMPLES);
export const poseSchema = z
  .strictObject({
    t: z.array(z.number().min(0).max(400_000)).max(POSE_SAMPLES),
    body: unit,
    upper: unit,
    hx: position,
    hy: position,
    nx: position,
    ny: position,
    ts: unit,
    lw: z.array(z.number().min(-5).max(5)).max(POSE_SAMPLES),
    rw: z.array(z.number().min(-5).max(5)).max(POSE_SAMPLES),
    tilt: z.array(z.number().min(-90).max(90)).max(POSE_SAMPLES),
    sw: unit,
    hw: unit,
    leg: unit,
    torso: unit,
    arm: unit,
  })
  .refine((track) => Object.values(track).every((series) => series.length === track.t.length), 'Every body series needs one value per sample.');

/* ------------------------------------------------------------------ analysis */

export interface VibeMotion {
  /** Shares of the take with the whole body / head to hips in frame. */
  inFrame: number;
  upper: number;
  /** Torso lengths moved a second (hips, head, hands together). */
  speed: number;
  level: 'still' | 'gentle' | 'groove' | 'high';
  bouncesPerMin: number;
  /** Side-to-side range of the hips, torso lengths. */
  sway: number;
  /** Share of the time a hand is above the shoulders. */
  armsUp: number;
  /** Middle shoulder tilt, degrees (a lean). */
  lean: number;
  note: string;
}

/** Body proportions as shares of the body's height (MediaPipe joint centres, middle of the take). */
export interface BodyRatios {
  shoulders: number;
  hips: number;
  legs: number;
  torso: number;
  arms: number;
  samples: number;
}

const mean = (values: readonly number[]): number => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const middle = (values: readonly number[]): number => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : 0);
const spread = (values: readonly number[]): number => {
  if (values.length < 5) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.9)]! - sorted[Math.floor(sorted.length * 0.1)]!;
};
const r2 = (value: number): number => Math.round(value * 100) / 100;

/** Turns of a signal that swings by more than `step` each way (a zig-zag count). */
function swings(values: readonly number[], step: number): number {
  let turns = 0;
  let direction = 0;
  let high = values[0] ?? 0;
  let low = high;
  for (const value of values) {
    if (direction === 0) {
      high = Math.max(high, value);
      low = Math.min(low, value);
      if (high - value > step) {
        direction = -1;
        low = value;
      } else if (value - low > step) {
        direction = 1;
        high = value;
      }
    } else if (direction > 0) {
      if (value > high) high = value;
      else if (high - value > step) {
        turns += 1;
        direction = -1;
        low = value;
      }
    } else if (value < low) low = value;
    else if (value - low > step) {
      turns += 1;
      direction = 1;
      high = value;
    }
  }
  return turns;
}

/** How the person moved over a take (null without enough readings). */
export function poseMotion(track: PoseTrack | null): VibeMotion | null {
  if (!track || track.t.length < 20) return null;
  const seen = track.t.map((_, index) => index).filter((index) => track.upper[index]! > 0.5 && track.ts[index]! > 0.02);
  const inFrame = r2(mean(track.body));
  const upper = r2(mean(track.upper));
  if (seen.length < 10) return { inFrame, upper, speed: 0, level: 'still', bouncesPerMin: 0, sway: 0, armsUp: 0, lean: 0, note: 'The body was hardly in frame.' };
  let moved = 0;
  let time = 0;
  for (let at = 1; at < seen.length; at += 1) {
    const a = seen[at - 1]!;
    const b = seen[at]!;
    const dt = (track.t[b]! - track.t[a]!) / 1000;
    if (dt <= 0 || dt > 0.5) continue;
    const size = (track.ts[a]! + track.ts[b]!) / 2;
    const hips = Math.hypot(track.hx[b]! - track.hx[a]!, track.hy[b]! - track.hy[a]!) / size;
    const head = Math.hypot(track.nx[b]! - track.nx[a]!, track.ny[b]! - track.ny[a]!) / size;
    const hands = Math.abs(track.lw[b]! - track.lw[a]!) + Math.abs(track.rw[b]! - track.rw[a]!);
    moved += hips + head * 0.5 + hands * 0.25;
    time += dt;
  }
  const speed = time ? r2(moved / time) : 0;
  const level: VibeMotion['level'] = speed < 0.12 ? 'still' : speed < 0.35 ? 'gentle' : speed < 0.8 ? 'groove' : 'high';
  const span = (track.t[seen.at(-1)!]! - track.t[seen[0]!]!) / 60_000;
  const height = seen.map((index) => track.hy[index]! / track.ts[index]!);
  const bouncesPerMin = span > 0.1 ? Math.round(swings(height, 0.035) / 2 / span) : 0;
  const sway = r2(spread(seen.map((index) => track.hx[index]! / track.ts[index]!)));
  const armsUp = r2(seen.filter((index) => Math.max(track.lw[index]!, track.rw[index]!) > 0).length / seen.length);
  const lean = Math.round(middle(seen.map((index) => track.tilt[index]!)));
  const habits = [
    { still: 'barely moving', gentle: 'a gentle, laid-back vibe', groove: 'a steady groove', high: 'big, high-energy movement' }[level],
    bouncesPerMin >= 40 ? `bouncing on the beat (about ${bouncesPerMin} a minute)` : bouncesPerMin >= 15 ? `a light bounce (about ${bouncesPerMin} a minute)` : '',
    sway >= 0.6 ? 'wide side-to-side sway' : sway >= 0.25 ? 'swaying side to side' : '',
    armsUp >= 0.3 ? `hands up ${Math.round(armsUp * 100)}% of the time` : armsUp >= 0.1 ? 'hands up now and then' : '',
    Math.abs(lean) >= 6 ? `leans ${lean > 0 ? 'one way' : 'the other way'} with the shoulders` : '',
  ].filter(Boolean);
  return { inFrame, upper, speed, level, bouncesPerMin, sway, armsUp, lean, note: `${habits.join(', ')}.`.replace(/^./, (letter) => letter.toUpperCase()) };
}

/** The body's proportions over a take (null when the whole body was rarely in frame). */
export function bodyRatios(track: PoseTrack | null): BodyRatios | null {
  if (!track) return null;
  const full = track.t.map((_, index) => index).filter((index) => track.body[index]! > 0.5 && track.sw[index]! > 0 && track.leg[index]! > 0);
  if (full.length < 10) return null;
  const of = (series: number[]): number => r2(middle(full.map((index) => series[index]!)) * 100) / 100;
  return { shoulders: of(track.sw), hips: of(track.hw), legs: of(track.leg), torso: of(track.torso), arms: of(track.arm), samples: full.length };
}

/** Several takes' proportions as one (the middle of each, weighted by how much body each saw). */
export function mergeRatios(list: readonly (BodyRatios | null | undefined)[]): BodyRatios | null {
  const kept = list.filter((item): item is BodyRatios => Boolean(item));
  if (!kept.length) return null;
  const weighted = (pick: (item: BodyRatios) => number): number => r2((kept.reduce((sum, item) => sum + pick(item) * item.samples, 0) / kept.reduce((sum, item) => sum + item.samples, 0)) * 100) / 100;
  return {
    shoulders: weighted((item) => item.shoulders),
    hips: weighted((item) => item.hips),
    legs: weighted((item) => item.legs),
    torso: weighted((item) => item.torso),
    arms: weighted((item) => item.arms),
    samples: kept.reduce((sum, item) => sum + item.samples, 0),
  };
}

/** For the director: the proportions, with what is typical, in plain words. */
export function ratiosText(ratios: BodyRatios | null): string {
  if (!ratios) return 'Body proportions: not measured (the whole body was rarely in frame).';
  return (
    `Body proportions measured from 3D body landmarks (joint centres, as shares of their height; typical adults: shoulders 0.20-0.24, hips 0.11-0.14, hip to ankle 0.44-0.50, shoulder to hip 0.28-0.32): ` +
    `shoulders ${ratios.shoulders}, hips ${ratios.hips}, legs ${ratios.legs}, torso ${ratios.torso}, arms ${ratios.arms} (${ratios.samples} readings).`
  );
}

/* ------------------------------------------------------------------ the parts */

/** A vibe part's length (seconds): long enough to get into it, short enough to redo. */
const TARGET = 30;
const SHORTEST = 18;
const LONGEST = 42;

/**
 * The whole song in consecutive parts (no gaps: every second of the song is someone's moves),
 * each cut where the singing pauses when it can. `lines` are on the song's (the mix's) time, shown
 * on the page so they can sing along if they like.
 */
export function planVibeParts(seconds: number, lines: readonly CaptureLine[]): { index: number; from: number; to: number; lines: CaptureLine[]; tips: string[]; tricky: string[] }[] {
  const sung = lines.filter((line) => line.text.trim() && line.end > line.start).sort((a, b) => a.start - b.start);
  const parts: { index: number; from: number; to: number; lines: CaptureLine[]; tips: string[]; tricky: string[] }[] = [];
  let from = 0;
  while (from < seconds - 1 && parts.length < 30) {
    let to = Math.min(seconds, from + TARGET);
    if (seconds - to < SHORTEST) to = seconds;
    else {
      // A cut between lines near the target, else at the end of the line running over it.
      const cuts = sung
        .map((line, index) => ({ at: (line.end + (sung[index + 1]?.start ?? line.end + 1)) / 2, gap: (sung[index + 1]?.start ?? line.end + 1) - line.end }))
        .filter((cut) => cut.gap >= 0.3 && cut.at >= from + SHORTEST && cut.at <= from + LONGEST);
      const best = cuts.sort((a, b) => Math.abs(a.at - (from + TARGET)) - Math.abs(b.at - (from + TARGET)))[0];
      if (best) to = best.at;
      else {
        const inside = sung.find((line) => line.start < to && line.end > to);
        if (inside && inside.end <= from + LONGEST) to = inside.end + 0.1;
      }
    }
    to = Math.round(Math.min(seconds, to) * 100) / 100;
    parts.push({ index: parts.length, from: Math.round(from * 100) / 100, to, lines: sung.filter((line) => line.start >= from - 0.05 && line.start < to), tips: [], tricky: [] });
    from = to;
  }
  return parts;
}

export const VIBE_GENERAL = [
  'Prop the phone up (on a shelf, a chair, against books) about 2-3 metres away, so you are in frame from head to feet the whole time.',
  'Wear headphones and move like you would to this song at a show or a party: the bounce, the sway, the hands, the attitude. No need to sing.',
  'Light in front of you (a window or a lamp), one person in frame, a little space to move.',
  'Wear something that shows your shape (not a big coat): the video copies your build and how you move, never your outfit or your room.',
];

/* ------------------------------------------------------------------ one part */

export interface VibeTake {
  motion: VibeMotion | null;
  ratios: BodyRatios | null;
  /** How they move in this part, for the video model (the director's words). */
  note: string;
  /** The body frame as the director saw it in this part's frames. */
  build: string;
  poseKey?: string | undefined;
}

const VibeLookSchema = z.object({
  onePerson: z.boolean().describe('Only one person is in the frames'),
  fullBody: z.boolean().describe('The whole body, head to feet (at least head to knees), is in frame in most frames'),
  light: z.boolean().describe('The body is lit well enough to see the movement and the body shape'),
  moving: z.boolean().describe('They are visibly moving to music (bounce, sway, steps, arms, head), not standing still'),
  note: z
    .string()
    .describe('For a video model, 30-70 words: HOW they move in this part (steps, bounce, sway, hips, shoulders, arms and hands, head, energy and attitude). Movement only, never looks, clothes or the room.'),
  build: z.string().describe('Their body frame in casting words, 5-15 words (e.g. "tall and lean, long legs, narrow shoulders"). Professional, neutral words only.'),
  coach: z.string().describe('If it must be redone: one or two friendly, specific sentences on what to change. Empty when it is usable.'),
});

/**
 * Checks one recorded vibe part: frames across it, the body track from the page, the director's
 * reading. From the third try a usable take is kept (never a loop without end).
 */
export async function checkVibeTake(input: {
  video: string;
  dir: string;
  durationSec: number;
  part: { index: number; from: number; to: number };
  offset: number;
  track: PoseTrack | null;
  attempts: number;
  /** Uploads one frame of the take, returns its key. */
  saveFrame: (file: string, index: number) => Promise<string>;
}): Promise<{ ok: boolean; coach: string; frames: string[]; vibe: VibeTake }> {
  const length = input.part.to - input.part.from;
  const motion = poseMotion(input.track);
  const ratios = bodyRatios(input.track);
  const frames: string[] = [];
  const count = 4;
  for (let index = 0; index < count; index += 1) {
    const at = Math.min(input.durationSec - 0.05, input.offset + (length * (index + 0.5)) / count);
    const file = join(input.dir, `vibe-${index}.jpg`);
    await ffmpeg(['-ss', Math.max(0, at).toFixed(2), '-i', input.video, '-frames:v', '1', '-vf', "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', file]);
    frames.push(await input.saveFrame(file, index));
  }
  const blocks = await Promise.all(frames.map((key) => photoBlock(key)));
  const measured = motion
    ? `Body tracking for this part: whole body in frame ${Math.round(motion.inFrame * 100)}% of the time, head to hips ${Math.round(motion.upper * 100)}%; ${motion.note} ${ratiosText(ratios)}`
    : 'No body tracking from this device: judge from the frames.';
  const { data: look } = await parse(
    'music-video',
    VibeLookSchema,
    `You are ${env.BOT_NAME}, checking a person's self-recorded "vibe" video for a music video: them moving to the song, full body. It guides how they move and their body frame in the video ` +
      '(their face and styling come from casting photos). Judge only: one person, whole body visible, lit, really moving with the music. Never comment on attractiveness. Be kind and specific.',
    [{ type: 'text', text: `Part ${input.part.index + 1} (${Math.round(length)} s of the song). ${measured}` }, ...blocks.flatMap((block, index) => [{ type: 'text' as const, text: `Frame ${index}` }, block])],
    { effort: 'low' },
  );
  const framed = motion ? motion.inFrame >= 0.6 || (motion.upper >= 0.9 && motion.inFrame >= 0.3) : look.fullBody;
  const moving = look.moving && (!motion || motion.level !== 'still');
  const reasons: string[] = [];
  if (!framed) reasons.push('Step back (or put the phone further away) so you are in frame from head to feet the whole time.');
  if (!moving) reasons.push('Move with the song: let your body ride the beat (a bounce, a sway, your arms, your head), the way you would vibe to it at a show.');
  if (!look.onePerson) reasons.push('Only you in frame, please.');
  if (!look.light && reasons.length < 2) reasons.push('Turn toward a window or a lamp so your body is lit from the front.');
  if (look.coach.trim() && !reasons.length && !(framed && moving && look.onePerson && look.light)) reasons.push(look.coach.trim());
  const passed = framed && moving && look.onePerson && look.light;
  const usable = look.onePerson && (framed || Boolean(motion && motion.upper >= 0.8)) && (moving || Boolean(motion && motion.level !== 'still'));
  const accepted = !passed && input.attempts >= 3 && usable;
  const ok = passed || accepted;
  const polish = accepted
    ? `Kept after ${input.attempts} tries: ${reasons[0] ?? 'it is close enough'} ${env.BOT_NAME} will work with it.`
    : motion?.level === 'gentle'
      ? 'Usable. If the song lifts in the next part, let your moves get bigger: the video copies them.'
      : '';
  return {
    ok,
    coach: ok ? polish : reasons.slice(0, 2).join(' ') || 'Record the part again, whole body in frame, moving with the song.',
    frames,
    vibe: { motion, ratios, note: look.note.trim().slice(0, 400), build: look.build.trim().slice(0, 120) },
  };
}

/* ------------------------------------------------------------------ the review */

const VibeReviewSchema = z.object({
  verdict: z.enum(['APPROVE', 'RETAKES']).describe('APPROVE when the parts show clearly how they move and their body; RETAKES only when a part would mislead the video'),
  summary: z.string().describe('For whoever started it, 1-2 plain sentences on what was captured (or what needs redoing).'),
  retakes: z.array(z.object({ part: z.number().int(), reason: z.string().describe('Short, for them'), howTo: z.string().describe('How to do it this time, one sentence') })),
  moves: z
    .string()
    .describe(
      'How this person moves to music, for a video model, 70-140 words: their signature moves, bounce and footwork, hips and shoulders, arms and hands, head, how it grows with the song, attitude. Movement only, never looks, clothes or room.',
    ),
  build: z.string().describe('Their body frame in casting words, 6-20 words (frame, shoulders, legs, posture). Professional, neutral words only.'),
  heightCm: z.number().int().describe('Height estimate in cm from the frames and proportions (used only when they did not give it)'),
  heightConfidence: z.enum(['low', 'medium', 'high']),
  partNotes: z.array(z.object({ part: z.number().int(), note: z.string().describe('How they move in this part, 15-40 words, movement only') })),
  stills: z.array(z.number().int()).describe('Indexes of 2-4 frames that best show their whole body and how they move'),
});
export type VibeReview = z.infer<typeof VibeReviewSchema>;

/** The director watches the whole vibe session (frames + measurements of every part). */
export async function reviewVibe(input: {
  parts: { index: number; from: number; to: number }[];
  takes: Record<string, { frames?: string[] | undefined; vibe?: VibeTake | undefined } | undefined>;
  heightCm: number | null;
}): Promise<{ data: VibeReview; shown: string[]; ratios: BodyRatios | null; motion: VibeMotion | null }> {
  const shown: string[] = [];
  const lines: string[] = [];
  for (const part of input.parts) {
    const take = input.takes[String(part.index)];
    if (!take?.frames?.length) continue;
    for (const index of [0, 2]) if (take.frames[index]) shown.push(take.frames[index]!);
    lines.push(`Part ${part.index} (${Math.round(part.from)}-${Math.round(part.to)} s): ${take.vibe?.motion?.note ?? 'no tracking'} Director: ${take.vibe?.note ?? ''} Frame: ${take.vibe?.build ?? ''}`);
  }
  const ratios = mergeRatios(input.parts.map((part) => input.takes[String(part.index)]?.vibe?.ratios));
  const motion = mergeMotion(input.parts.map((part) => input.takes[String(part.index)]?.vibe?.motion));
  const images = shown.slice(0, 16);
  const blocks = await Promise.all(images.map((key) => photoBlock(key)));
  const { data } = await parse(
    'music-video',
    VibeReviewSchema,
    `You are ${env.BOT_NAME}, the music-video director, approving a cast member's vibe video (them moving to the whole song, full body). It guides how they move in the video and their body frame; ` +
      'their face and styling come from casting photos. Approve unless a part would mislead the video. Body words stay professional and neutral.',
    [
      {
        type: 'text',
        text: `${lines.join('\n')}\n${ratiosText(ratios)}${input.heightCm ? `\nThey gave their height: ${input.heightCm} cm (it wins over any estimate).` : ''}${motion ? `\nOver the session: ${motion.note}` : ''}`,
      },
      ...images.flatMap((_, index) => [{ type: 'text' as const, text: `Frame ${index}` }, blocks[index]!]),
    ],
  );
  return { data, shown: images, ratios, motion };
}

/** Several takes' movement as one. */
export function mergeMotion(list: readonly (VibeMotion | null | undefined)[]): VibeMotion | null {
  const kept = list.filter((item): item is VibeMotion => Boolean(item));
  if (!kept.length) return null;
  const speed = r2(middle(kept.map((item) => item.speed)));
  const level: VibeMotion['level'] = speed < 0.12 ? 'still' : speed < 0.35 ? 'gentle' : speed < 0.8 ? 'groove' : 'high';
  const merged = {
    inFrame: r2(mean(kept.map((item) => item.inFrame))),
    upper: r2(mean(kept.map((item) => item.upper))),
    speed,
    level,
    bouncesPerMin: Math.round(middle(kept.map((item) => item.bouncesPerMin))),
    sway: r2(middle(kept.map((item) => item.sway))),
    armsUp: r2(mean(kept.map((item) => item.armsUp))),
    lean: Math.round(middle(kept.map((item) => item.lean))),
  };
  const levels = kept.map((item) => item.level);
  const builds = levels.length > 1 && levels[0] !== levels.at(-1) ? `, from ${levels[0]} to ${levels.at(-1)} across the song` : '';
  return { ...merged, note: `${{ still: 'Mostly still', gentle: 'A gentle, laid-back vibe', groove: 'A steady groove', high: 'Big, high-energy movement' }[level]}${builds}; ${merged.bouncesPerMin >= 15 ? `bounces about ${merged.bouncesPerMin} a minute, ` : ''}${merged.sway >= 0.25 ? 'sways side to side, ' : ''}hands up ${Math.round(merged.armsUp * 100)}% of the time.` };
}

/* ------------------------------------------------------------------ on the character */

/** The approved vibe on the character (mv_characters.vibe). */
export interface CharacterVibe {
  captureId: string;
  at: string;
  /** The song it was recorded to (the project's mix then): its clips are used only while it is still the mix. */
  songKey: string;
  parts: { index: number; from: number; to: number; key: string; contentType: string; offsetMs: number; note: string; level: VibeMotion['level'] | null }[];
  moves: string;
  motion: VibeMotion | null;
  body: { heightCm: number | null; heightSource: 'given' | 'estimate' | null; build: string; ratios: BodyRatios | null };
  stills: string[];
}

/**
 * Approved: the recordings and stills are copied to the character (they outlive the capture), the
 * character gets the vibe and its attributes follow (height they gave, or an estimate when it had
 * none; build; signature moves).
 */
export async function applyVibe(input: {
  captureId: string;
  workspaceFolder: string;
  characterId: string;
  songKey: string;
  parts: { index: number; from: number; to: number }[];
  takes: Record<string, { key: string; contentType: string; offsetMs: number; frames?: string[] | undefined; vibe?: VibeTake | undefined } | undefined>;
  review: { data: VibeReview; shown: string[]; ratios: BodyRatios | null; motion: VibeMotion | null };
  heightCm: number | null;
}): Promise<CharacterVibe> {
  const folder = `${input.workspaceFolder}/characters/${input.characterId}/vibe/${input.captureId.slice(0, 8)}/`;
  const parts: CharacterVibe['parts'] = [];
  for (const part of input.parts) {
    const take = input.takes[String(part.index)];
    if (!take) continue;
    const key = `${folder}part-${part.index}.${take.key.split('.').pop() ?? 'webm'}`;
    await copyObject(take.key, key);
    const note = input.review.data.partNotes.find((item) => item.part === part.index)?.note ?? take.vibe?.note ?? '';
    parts.push({ index: part.index, from: part.from, to: part.to, key, contentType: take.contentType, offsetMs: take.offsetMs, note: note.slice(0, 300), level: take.vibe?.motion?.level ?? null });
  }
  const picked = input.review.data.stills.flatMap((index) => (input.review.shown[index] ? [input.review.shown[index]!] : [])).slice(0, 4);
  const stills: string[] = [];
  for (const key of picked.length ? picked : input.review.shown.slice(0, 3)) {
    const target = `${folder}still-${randomUUID().slice(0, 6)}.jpg`;
    await copyObject(key, target);
    stills.push(target);
  }
  const estimate = Math.max(120, Math.min(230, input.review.data.heightCm));
  const vibe: CharacterVibe = {
    captureId: input.captureId,
    at: new Date().toISOString(),
    songKey: input.songKey,
    parts,
    moves: input.review.data.moves.trim().slice(0, 900),
    motion: input.review.motion,
    body: {
      heightCm: input.heightCm ?? (input.review.data.heightConfidence === 'low' ? null : estimate),
      heightSource: input.heightCm ? 'given' : input.review.data.heightConfidence === 'low' ? null : 'estimate',
      build: input.review.data.build.trim().slice(0, 160),
      ratios: input.review.ratios,
    },
    stills,
  };
  const [character] = await sql<{ attributes: CharacterAttributes | null }[]>`SELECT attributes FROM mv_characters WHERE id = ${input.characterId}`;
  const attributes: CharacterAttributes = { ...(character?.attributes ?? {}) };
  // What they typed is a fact; an estimate only fills a gap.
  if (input.heightCm) attributes.heightCm = input.heightCm;
  else if (!attributes.heightCm && vibe.body.heightCm) attributes.heightCm = vibe.body.heightCm;
  if (vibe.body.build) attributes.build = vibe.body.build;
  attributes.signatureMoves = vibe.moves.slice(0, 300);
  await sql`UPDATE mv_characters SET vibe = ${json(vibe)}, attributes = ${json(attributes)}, updated_at = now() WHERE id = ${input.characterId}`;
  logger.info({ characterId: input.characterId, parts: parts.length }, 'vibe applied to character');
  return vibe;
}

/* ------------------------------------------------------------------ in the shots */

/** The longest motion clip a reference shot is given (Seedance takes up to 15 s of reference video). */
export const MOTION_CLIP_MAX = 15;

/**
 * The vibe at a moment of the mix: that part's note, and the slice of the recording (when it is long
 * enough). Each recording also holds its count-in (the song plays from a few seconds before the part),
 * so a scene starting just before a part is covered by that part's recording.
 */
export function vibeAt(vibe: CharacterVibe, start: number, seconds: number): { note: string; clip: { key: string; from: number; seconds: number } | null } | null {
  const covering = vibe.parts
    .map((part) => ({ part, begins: part.from - part.offsetMs / 1000 }))
    .filter((item) => start >= item.begins - 0.05 && start < item.part.to)
    .sort((a, b) => b.part.to - a.part.to);
  const best = covering[0];
  const own = vibe.parts.find((part) => start >= part.from - 0.05 && start < part.to) ?? best?.part;
  if (!own) return null;
  const length = best ? Math.min(seconds, MOTION_CLIP_MAX, best.part.to - start) : 0;
  return {
    note: own.note,
    clip: best && length >= 2 ? { key: best.part.key, from: Math.max(0, start - best.part.from + best.part.offsetMs / 1000), seconds: Math.round(length * 100) / 100 } : null,
  };
}

/** The body as measured, for every shot with them (one line). */
export function bodyLine(name: string, vibe: CharacterVibe): string {
  const height = vibe.body.heightCm ? `about ${vibe.body.heightCm} cm tall` : '';
  const parts = [height, vibe.body.build].filter(Boolean);
  return parts.length ? `${name}'s body, from their own full-length video (never changes between shots): ${parts.join('; ')}.` : '';
}

/** How they move here, for the video model. */
export function movementLine(name: string, vibe: CharacterVibe, at: { note: string } | null, many: boolean): string {
  return `${many ? `${name}: ` : ''}moves like their own video (copy the rhythm, bounce, sway, arms and head, never its clothes or room): ${vibe.moves.slice(0, 260)}${at?.note ? ` At this moment of the song: ${at.note}` : ''}`;
}

/** Cuts the recording's slice for a shot: video only, 720p at most, H.264 (what the reference endpoints take). */
export async function cutMotionClip(source: string, from: number, seconds: number, out: string): Promise<void> {
  await ffmpeg([
    '-y',
    '-ss',
    from.toFixed(2),
    '-i',
    source,
    '-t',
    seconds.toFixed(2),
    '-an',
    '-vf',
    "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))',fps=30",
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    out,
  ]);
}
