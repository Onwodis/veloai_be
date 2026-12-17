/**
 * The AI polish pass, run before stitching a music video (free, no AI calls):
 *
 *   Tempo     the mix's tracked analysis (beats that follow drift + real bar
 *             lines), moved onto the video timeline (minus the song start).
 *   Beat sync each cut between two locked scenes moves onto the nearest bar
 *             line (±0.35 s) or beat (±0.25 s). Cuts next to lip-synced shots
 *             never move, and cut points (not lengths) are snapped, so shifts
 *             never accumulate and the picture stays on the song's timeline.
 *   Transitions  scenes left on "AI decides": hard cut on the beat by default
 *             (how real videos are cut); dip to black on a big drop; one-beat
 *             crossfade only in slow, smooth passages. Never zoom / whip / flash.
 *   Flops     every locked take is checked with ffmpeg: mostly black, mostly
 *             frozen, or far shorter than its scene → flagged with the reason
 *             so it can be regenerated in one click.
 *
 * Only locked scenes take part. The report is saved on the project.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, ffmpegLog, probe } from '../media/ffmpeg.js';
import { downloadToFile } from '../services/storage.service.js';
import { json, sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import type { Transition } from '../studio/cinema.js';
import { songContext } from './songmap.js';
import { moodOf, type MomentKind, type Mood } from './songFeel.js';
import { parseEdits } from '../studio/clipEdits.js';
import type { ShotEffect } from '../media/fxLibrary.js';
import { syncPlan, type ShotSync, type SyncPlan } from './sync.js';

const RATE = 11025;
const HOP = 256;

export interface PolishReport {
  at: string;
  bpm: number | null;
  beatCount: number;
  scenes: number;
  snapped: { sceneId: string; position: number; from: number; to: number }[];
  transitions: { sceneId: string; position: number; transition: Transition; reason: string }[];
  flops: { sceneId: string; position: number; takeId: string; reason: string }[];
  /** Smart effects the director placed from the music (drum rolls, drops), per scene. */
  effects?: { sceneId: string; position: number; effects: string[] }[];
  totalSeconds: number;
  /** Song sync check: which slice of the song each shot plays; left-out parts. */
  sync?: {
    continuous: boolean;
    lipSyncShots: number;
    /** Lip-synced shots that keep the exact words their take was synced to. */
    lipSyncLocked: number;
    shots: Pick<ShotSync, 'sceneId' | 'position' | 'lipSync' | 'songFrom' | 'drift' | 'source' | 'note'>[];
    skipped: SyncPlan['skipped'];
  };
}

export interface SongAnalysis {
  bpm: number | null;
  beats: number[];
  /** Bar starts (beat 1), from the tempo tracker. */
  downbeats: number[];
  /** Section starts (verse → chorus…), seconds. */
  sectionStarts: number[];
  /** RMS energy per 0.5 s window, normalised 0-1. */
  energy: number[];
  /** The song's feel on the video timeline (songFeel.ts): its big moments and its emotion per 0.5 s. */
  moments?: { time: number; kind: MomentKind; strength: number; until?: number | undefined; rate?: number | undefined }[];
  arousal?: number[];
  valence?: number[];
  /** Kick drum hits on the video timeline (rhythm.ts band 0), strength 0-1. */
  kicks?: { time: number; strength: number }[];
}

/**
 * The song on the VIDEO timeline: the tracked analysis of the working mix
 * (beats that follow tempo drift, real downbeats), shifted by the song start so
 * beat times line up with scene cuts. Falls back to a fixed-grid estimate.
 */
export async function songOnTimeline(projectId: string, songKey: string, dir: string): Promise<SongAnalysis> {
  const context = await songContext(projectId).catch(() => null);
  const analysis = context?.analysis;
  if (analysis && analysis.beats.length >= 8) {
    const shift = context.songStart;
    const onVideo = (times: number[]): number[] => times.map((time) => +(time - shift).toFixed(3)).filter((time) => time >= 0);
    // Energy windows are 0.5 s; drop the ones before the song start.
    const skip = Math.round(shift / 0.5);
    const { projectRhythm } = await import('./lyricVideo.js');
    const rhythm = await projectRhythm(projectId).catch(() => null);
    const kicks = (rhythm?.hits ?? []).filter(([time, band, strength]) => band === 0 && strength >= 35 && time - shift >= 0).map(([time, , strength]) => ({ time: +(time - shift).toFixed(3), strength: +(strength / 99).toFixed(2) }));
    return {
      kicks,
      bpm: analysis.bpm,
      beats: onVideo(analysis.beats),
      downbeats: onVideo(analysis.downbeats ?? []),
      sectionStarts: onVideo(analysis.sections.slice(1).map((section) => section.start)),
      energy: analysis.energy.slice(skip),
      ...(analysis.feel
        ? {
            moments: analysis.feel.moments
              .map((moment) => ({
                time: +(moment.time - shift).toFixed(3),
                kind: moment.kind,
                strength: moment.strength,
                until: moment.until === undefined ? undefined : +(moment.until - shift).toFixed(3),
                rate: moment.rate,
              }))
              .filter((moment) => (moment.until ?? moment.time) >= 0),
            arousal: analysis.feel.arousal.slice(skip),
            valence: analysis.feel.valence.slice(skip),
          }
        : {}),
    };
  }
  const fallback = await analyseSong(songKey, dir);
  return { ...fallback, downbeats: fallback.beats.filter((_, index) => index % 4 === 0), sectionStarts: [] };
}

async function analyseSong(songKey: string, dir: string): Promise<Omit<SongAnalysis, 'downbeats' | 'sectionStarts'>> {
  const song = join(dir, 'song');
  const pcm = join(dir, 'song.f32');
  await downloadToFile(songKey, song);
  await ffmpeg(['-i', song, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', pcm]);
  const buffer = await readFile(pcm);
  const data = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));

  const frames = Math.floor(data.length / HOP);
  const envelope = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let at = frame * HOP; at < (frame + 1) * HOP; at += 1) sum += data[at]! * data[at]!;
    envelope[frame] = Math.sqrt(sum / HOP);
  }
  const onset = new Float32Array(frames);
  for (let frame = 1; frame < frames; frame += 1) onset[frame] = Math.max(0, envelope[frame]! - envelope[frame - 1]!);

  // Energy curve (0.5 s windows) for transition choices.
  const window = Math.round((RATE * 0.5) / HOP);
  const energy: number[] = [];
  for (let frame = 0; frame < frames; frame += window) {
    let sum = 0;
    for (let at = frame; at < Math.min(frames, frame + window); at += 1) sum += envelope[at]!;
    energy.push(sum / window);
  }
  const top = Math.max(1e-6, ...energy);
  const normalised = energy.map((value) => value / top);

  const fps = RATE / HOP;
  let bestLag = 0;
  let best = 0;
  for (let lag = Math.floor((fps * 60) / 180); lag <= Math.ceil((fps * 60) / 70); lag += 1) {
    let sum = 0;
    for (let frame = lag; frame < frames; frame += 1) sum += onset[frame]! * onset[frame - lag]!;
    if (sum > best) {
      best = sum;
      bestLag = lag;
    }
  }
  if (!bestLag) return { bpm: null, beats: [], energy: normalised };
  // Beat phase: the offset whose beat positions collect the most onset energy.
  let bestPhase = 0;
  let phaseScore = -1;
  for (let phase = 0; phase < bestLag; phase += 1) {
    let sum = 0;
    for (let frame = phase; frame < frames; frame += bestLag) sum += onset[frame]!;
    if (sum > phaseScore) {
      phaseScore = sum;
      bestPhase = phase;
    }
  }
  const beats: number[] = [];
  for (let frame = bestPhase; frame < frames; frame += bestLag) beats.push(+(frame / fps).toFixed(3));
  return { bpm: Math.round((fps * 60) / bestLag), beats, energy: normalised };
}

export async function checkTake(videoKey: string, expected: number, dir: string, name: string): Promise<string | null> {
  const file = join(dir, `${name}.mp4`);
  await downloadToFile(videoKey, file);
  const { durationSec } = await probe(file);
  if (durationSec < expected * 0.6) return `Only ${durationSec.toFixed(1)} s of footage for a ${expected} s scene`;
  const log = await ffmpegLog(['-i', file, '-vf', 'blackdetect=d=0.3:pix_th=0.08,freezedetect=n=0.003:d=0.8', '-an', '-f', 'null', '-']);
  const black = [...log.matchAll(/black_duration:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  const frozen = [...log.matchAll(/freeze_duration: ([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  if (black / durationSec > 0.4) return `${Math.round((black / durationSec) * 100)}% of the take is black`;
  if (frozen / durationSec > 0.5) return `${Math.round((frozen / durationSec) * 100)}% of the take is frozen (no motion)`;
  return null;
}

/** What the cut sits on in the song, for the transition choice. */
interface CutFeel {
  /** The song's moment at the cut (a drop, a breakdown, a build starting). */
  moment?: MomentKind | undefined;
  /** A drum roll lands on this cut. */
  roll?: boolean | undefined;
  moodBefore?: Mood | undefined;
  moodAfter?: Mood | undefined;
  /** How charged the music is just after the cut (0-1). */
  arousal?: number | undefined;
  /** The transition chosen for the cut before (no move twice in a row). */
  previous?: Transition | null | undefined;
  /** Cuts since the last motivated (non-cut) transition inside this section. */
  plainRun?: number | undefined;
  /** A kick drum right on the cut (strength 0-1, within ±70 ms). */
  kick?: number | undefined;
  /** The energy's slope across the cut: arousal over the next 2 s minus the 4 s before (−1 … 1). */
  momentum?: number | undefined;
}

const SOFT_MOODS: ReadonlySet<Mood> = new Set(['tender', 'reflective', 'melancholic']);
const BRIGHT_MOODS: ReadonlySet<Mood> = new Set(['euphoric', 'uplifting', 'tender']);
const HARD_MOODS: ReadonlySet<Mood> = new Set(['intense', 'driving', 'brooding']);

/**
 * What a music-video editor would do at this cut, from the music: hard cuts on the beat stay the
 * backbone, and the moves are motivated by the song, from the cinematic library (media/fxLibrary.ts):
 * a drum roll landing gets a zoom punch / whip / chroma tear, a drop an exposure punch or a smash
 * cut, a breakdown a lens dip or light leak, a new section a light leak, film burn, whip or luma fade
 * by its mood, and inside a section every other cut or so a move in the section's feel. Never the
 * same move twice in a row; the artist can set any cut by hand (the AI then leaves it alone).
 */
export function chooseTransition(before: number, after: number, bpm: number | null, intoSection: boolean, feel: CutFeel = {}): { transition: Transition; reason: string } {
  const not = (...options: Transition[]): Transition => options.find((option) => option !== feel.previous) ?? options[0]!;
  const mood = feel.moodAfter;
  const charged = (feel.arousal ?? after) >= 0.6;
  const delta = after - before;
  if (feel.roll) {
    const transition = mood && HARD_MOODS.has(mood) ? not('zoom-punch', 'chroma-tear', 'spin-blur') : mood && BRIGHT_MOODS.has(mood) ? not('whip-pan', 'spin-blur', 'zoom-punch') : not('zoom-punch', 'whip-pan');
    return { transition, reason: `a drum roll lands here: ${transition.replace('-', ' ')} timed to land on the downbeat` };
  }
  if (feel.moment === 'drop') {
    const transition = not('exposure-punch', 'cut');
    return { transition, reason: transition === 'cut' ? 'the beat drops here: smash cut right on the drop' : 'the beat drops here: the picture blows out on the downbeat and lands in the new shot' };
  }
  if (feel.moment === 'breakdown') {
    const transition = mood && BRIGHT_MOODS.has(mood) ? not('light-leak', 'lens-dip') : not('lens-dip', 'luma-fade');
    return { transition, reason: `the song strips back here: ${transition.replace('-', ' ')}, timed in beats` };
  }
  if (feel.moment === 'build') return { transition: not('dolly-push', 'cut'), reason: 'the song starts building: one camera push carried across the cut' };
  // A hard kick right on a cut inside a section: nothing hits harder than a clean cut on it.
  if (!intoSection && (feel.kick ?? 0) >= 0.7 && charged) return { transition: 'cut', reason: `a hard kick lands on the cut (${Math.round((feel.kick ?? 0) * 100)}%): a clean cut on it hits harder than any transition` };
  // Momentum: the energy surging or collapsing across the cut.
  if (!intoSection && (feel.momentum ?? 0) >= 0.2) {
    const transition = mood && BRIGHT_MOODS.has(mood) ? not('whip-pan', 'zoom-punch') : not('zoom-punch', 'whip-pan');
    return { transition, reason: `the energy surges ${Math.round((feel.momentum ?? 0) * 100)}% across the cut: ${transition.replace('-', ' ')} rides it` };
  }
  if (!intoSection && (feel.momentum ?? 0) <= -0.22) return { transition: not('luma-fade', 'dip-black'), reason: `the energy drains ${Math.round(-(feel.momentum ?? 0) * 100)}% across the cut: ${'the picture sinks into the next shot'}` };
  if (intoSection) {
    if (delta > 0.15) {
      const transition = mood && BRIGHT_MOODS.has(mood) ? not('light-leak', 'whip-pan') : charged ? not('film-burn', 'whip-pan', 'zoom-punch') : not('whip-pan', 'light-leak');
      return { transition, reason: `the song lifts ${Math.round(delta * 100)}% into a new section: ${transition.replace('-', ' ')} on the downbeat` };
    }
    if (delta < -0.2) return { transition: not('lens-dip', 'luma-fade'), reason: `the song falls ${Math.round(-delta * 100)}% into a new section: the lens closes down into it` };
    const transition = mood && SOFT_MOODS.has(mood) ? not('luma-fade', 'dolly-push') : charged ? not('whip-pan', 'shutter') : not('cut', 'luma-fade');
    return { transition, reason: transition === 'cut' ? 'section change: hard cut on the downbeat' : `section change (${mood ?? 'steady'}): ${transition.replace('-', ' ')}` };
  }
  // Inside a section: mostly hard cuts on the beat; a motivated move every other cut or so.
  if (mood && SOFT_MOODS.has(feel.moodBefore ?? mood) && SOFT_MOODS.has(mood) && Math.abs(delta) < 0.15) {
    return (feel.plainRun ?? 0) >= 1 ? { transition: not('luma-fade', 'dolly-push', 'crossfade'), reason: `${mood} passage: the feeling carries across the cut` } : { transition: 'crossfade', reason: `${mood} passage: a one-beat crossfade` };
  }
  if (bpm && bpm < 90 && Math.abs(delta) < 0.12) return { transition: (feel.plainRun ?? 0) >= 1 ? not('dolly-push', 'crossfade') : 'crossfade', reason: `slow, smooth passage (${Math.round(bpm)} BPM): one camera move across the cut` };
  if (charged && (feel.plainRun ?? 0) >= 1) {
    const transition = not('bounce-in', 'shutter', 'zoom-punch');
    return { transition, reason: `high energy: ${transition.replace('-', ' ')} on the beat` };
  }
  return { transition: 'cut', reason: 'hard cut on the beat' };
}

/**
 * Smart effects for a scene from the song (local shot seconds): over a drum roll a burst of glitch
 * (hard moods) or shake (others) at the roll's own hit rate; a bounce on the bar it lands on and on a
 * drop inside the shot. Lip-synced shots keep the face readable: no glitch or shake, a gentler bounce.
 * At most three; each says why.
 */
export function smartEffects(input: { start: number; length: number; lipSync: boolean; bpm: number | null; moments: NonNullable<SongAnalysis['moments']>; mood: Mood | undefined }): ShotEffect[] {
  const { start, length } = input;
  const out: ShotEffect[] = [];
  const local = (time: number): number => +(time - start).toFixed(2);
  const beatRate = input.bpm && input.bpm >= 40 && input.bpm <= 240 ? +(input.bpm / 60).toFixed(3) : 2;
  const beat = 1 / beatRate;
  const id = (kind: string, time: number): string => `auto-${kind}-${Math.round(time * 100)}`.slice(0, 40);
  const bounce = (at: number, beats: number, amount: number, why: string): void => {
    const from = local(at);
    if (from < 0.1 || from > length - 0.3) return;
    out.push({ id: id('bounce', at), effect: 'bounce', start: from, end: +Math.min(length, from + beats * beat).toFixed(2), amount: input.lipSync ? Math.min(0.3, amount) : amount, rate: beatRate, auto: true, why });
  };
  for (const moment of input.moments) {
    if (moment.kind === 'roll' && moment.until !== undefined) {
      const from = Math.max(0, local(moment.time));
      const to = Math.min(length, local(moment.until));
      if (!input.lipSync && to - from >= 0.25) {
        const hard = input.mood ? HARD_MOODS.has(input.mood) : false;
        out.push({
          id: id('roll', moment.time),
          effect: hard ? 'glitch' : 'shake',
          start: +from.toFixed(2),
          end: +to.toFixed(2),
          amount: +Math.min(0.85, 0.3 + 0.5 * moment.strength).toFixed(2),
          // Glitch bursts follow the roll's own hits (every other one: a burst needs room to read).
          rate: +Math.min(8, Math.max(1, (moment.rate ?? beatRate * 4) / 2)).toFixed(2),
          auto: true,
          why: `drum roll ${moment.time.toFixed(1)}-${moment.until.toFixed(1)} s`,
        });
      }
      bounce(moment.until, 2, 0.5, `the drum roll lands at ${moment.until.toFixed(1)} s`);
    } else if (moment.kind === 'drop') {
      bounce(moment.time, 4, 0.6, `the beat drops at ${moment.time.toFixed(1)} s`);
    }
  }
  return out.sort((a, b) => a.start - b.start).slice(0, 3);
}

/** A scene as the cut tools see it. */
export interface CutScene {
  id: string;
  position: number;
  durationSec: number;
  lipSync: boolean;
  transition: string;
  transitionMode: string;
}

/**
 * Beat sync: each cut between two neighbouring, non-lip-synced scenes moves onto the song's big moment
 * (a drop, breakdown or drum-roll landing within ±0.6 s), else a bar line within ±0.35 s, else the
 * nearest beat within ±0.25 s. Cut points are snapped (never lengths), so nothing drifts.
 */
export function snapCuts(scenes: readonly CutScene[], song: SongAnalysis): { durations: number[]; cuts: number[]; snapped: PolishReport['snapped'] } {
  const cuts: number[] = [];
  let at = 0;
  for (const scene of scenes) {
    at += scene.durationSec;
    cuts.push(at);
  }
  const durations = scenes.map((scene) => scene.durationSec);
  const snapped: PolishReport['snapped'] = [];
  for (let index = 0; index < scenes.length - 1; index += 1) {
    if (scenes[index]!.lipSync || scenes[index + 1]!.lipSync || !song.beats.length) continue;
    // A scene left out between them: the song jumps there, so there is no shared cut to move.
    if (scenes[index + 1]!.position !== scenes[index]!.position + 1) continue;
    const cut = cuts[index]!;
    const closest = (times: number[]): number | null => (times.length ? times.reduce((bestBeat, beat) => (Math.abs(beat - cut) < Math.abs(bestBeat - cut) ? beat : bestBeat), times[0]!) : null);
    const moment = closest((song.moments ?? []).flatMap((item) => (item.kind === 'drop' || item.kind === 'breakdown' ? [item.time] : item.kind === 'roll' && item.until !== undefined ? [item.until] : [])));
    const bar = closest(song.downbeats);
    const beat = closest(song.beats);
    const onMoment = moment !== null && Math.abs(moment - cut) <= 0.6;
    const nearest = onMoment ? moment : bar !== null && Math.abs(bar - cut) <= 0.35 ? bar : beat;
    if (nearest === null || Math.abs(nearest - cut) < 1 / 48) continue;
    if (!onMoment && (Math.abs(nearest - cut) > 0.35 || (nearest !== bar && Math.abs(nearest - cut) > 0.25))) continue;
    const shift = nearest - cut;
    if (durations[index]! + shift < 2 || durations[index + 1]! - shift < 2) continue;
    durations[index] = +(durations[index]! + shift).toFixed(3);
    durations[index + 1] = +(durations[index + 1]! - shift).toFixed(3);
    cuts[index] = nearest;
    snapped.push({ sceneId: scenes[index]!.id, position: scenes[index]!.position, from: +cut.toFixed(2), to: +nearest.toFixed(2) });
  }
  return { durations, cuts, snapped };
}

const mean = (values: readonly number[]): number | undefined => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined);

/** What the song does at a cut (video seconds): its moment, the roll landing, moods either side, kick, momentum. */
export function cutFeel(cut: number, song: SongAnalysis): Omit<CutFeel, 'previous' | 'plainRun'> & { before: number; after: number; intoSection: boolean } {
  const window = Math.floor(cut / 0.5);
  const moodAround = (from: number, to: number): Mood | undefined => {
    const arousal = mean(song.arousal?.slice(Math.max(0, from), Math.max(0, to)) ?? []);
    const valence = mean(song.valence?.slice(Math.max(0, from), Math.max(0, to)) ?? []);
    return arousal === undefined || valence === undefined ? undefined : moodOf(arousal, valence);
  };
  const ahead = mean(song.arousal?.slice(Math.max(0, window), window + 4) ?? []);
  const behind = mean(song.arousal?.slice(Math.max(0, window - 8), Math.max(0, window)) ?? []);
  const kick = (song.kicks ?? []).reduce((best, item) => (Math.abs(item.time - cut) <= 0.07 ? Math.max(best, item.strength) : best), 0);
  return {
    before: song.energy[Math.max(0, window - 2)] ?? 0.5,
    after: song.energy[Math.min(song.energy.length - 1, window + 2)] ?? 0.5,
    intoSection: song.sectionStarts.some((start) => Math.abs(start - cut) <= 1.5),
    moment: song.moments?.find((item) => item.kind !== 'peak' && item.kind !== 'roll' && Math.abs(item.time - cut) <= 0.75)?.kind,
    roll: Boolean(song.moments?.some((item) => item.kind === 'roll' && item.until !== undefined && Math.abs(item.until - cut) <= 0.6)),
    moodBefore: moodAround(window - 4, window),
    moodAfter: moodAround(window, window + 4),
    arousal: ahead,
    kick: kick || undefined,
    momentum: ahead !== undefined && behind !== undefined ? +(ahead - behind).toFixed(3) : undefined,
  };
}

/**
 * The transition at every cut, from the music (chooseTransition). Scenes the artist set by hand
 * (transitionMode MANUAL) keep theirs (`kept`) unless `all` is asked; no move twice in a row.
 */
export function pickTransitions(scenes: readonly CutScene[], cuts: readonly number[], song: SongAnalysis, opts: { all?: boolean } = {}): { sceneId: string; position: number; transition: Transition; reason: string; kept: boolean; at: number }[] {
  const out: { sceneId: string; position: number; transition: Transition; reason: string; kept: boolean; at: number }[] = [];
  let previous: Transition | null = null;
  let plainRun = 0;
  for (let index = 0; index < scenes.length - 1; index += 1) {
    const scene = scenes[index]!;
    const at = cuts[index]!;
    if (scene.transitionMode !== 'AI' && !opts.all) {
      previous = scene.transition as Transition;
      out.push({ sceneId: scene.id, position: scene.position, transition: previous, reason: 'set by you: kept', kept: true, at });
      continue;
    }
    const feel = cutFeel(at, song);
    const pick = chooseTransition(feel.before, feel.after, song.bpm, feel.intoSection, { ...feel, previous, plainRun: feel.intoSection ? 0 : plainRun });
    out.push({ sceneId: scene.id, position: scene.position, ...pick, kept: false, at });
    previous = pick.transition;
    plainRun = pick.transition === 'cut' || pick.transition === 'crossfade' ? plainRun + 1 : 0;
  }
  return out;
}

/** Runs the polish pass for a music video and saves the report. */
export async function polishProject(projectId: string, songKey: string): Promise<PolishReport> {
  const dir = await mkdtemp(join(tmpdir(), 'mv-polish-'));
  try {
    const scenes = await sql<(SceneRow & { takeKey: string | null; transitionMode: string })[]>`
      SELECT s.*, t.video_key AS take_key FROM studio_scenes s
      LEFT JOIN studio_takes t ON t.id = s.selected_take_id AND t.status = 'READY'
      WHERE s.project_id = ${projectId} AND s.shot_approved_at IS NOT NULL AND COALESCE(s.edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY s.position`;
    const song = await songOnTimeline(projectId, songKey, dir);
    const report: PolishReport = { at: new Date().toISOString(), bpm: song.bpm, beatCount: song.beats.length, scenes: scenes.length, snapped: [], transitions: [], flops: [], totalSeconds: 0 };

    // Beat sync: snap absolute cut points (never lengths, so nothing drifts).
    const snap = snapCuts(scenes, song);
    const { durations, cuts } = snap;
    report.snapped.push(...snap.snapped);
    for (const [index, scene] of scenes.entries()) {
      if (durations[index] !== scene.durationSec) await sql`UPDATE studio_scenes SET duration_sec = ${durations[index]!} WHERE id = ${scene.id}`;
    }

    // AI transitions from the music at each cut.
    for (const pick of pickTransitions(scenes, cuts, song)) {
      if (pick.kept) continue;
      await sql`UPDATE studio_scenes SET transition = ${pick.transition} WHERE id = ${pick.sceneId}`;
      report.transitions.push({ sceneId: pick.sceneId, position: pick.position, transition: pick.transition, reason: pick.reason });
    }

    // Smart effects from the song: bursts over drum rolls, a bounce where they land and on drops.
    // The artist's own effects stay; the director's earlier ones are replaced; a scene where the
    // artist removed one (smartFx off) is left alone.
    if (song.moments?.length) {
      let start = 0;
      for (const [index, scene] of scenes.entries()) {
        const length = durations[index]!;
        const edits = parseEdits(scene.edits);
        if (edits.smartFx) {
          const mid = Math.floor((start + length / 2) / 0.5);
          const arousal = song.arousal?.[mid];
          const valence = song.valence?.[mid];
          const effects = smartEffects({ start, length, lipSync: scene.lipSync, bpm: song.bpm, moments: song.moments, mood: arousal !== undefined && valence !== undefined ? moodOf(arousal, valence) : undefined });
          const own = edits.effects.filter((effect) => !effect.auto);
          const next = [...own, ...effects].slice(0, 12);
          const before = JSON.stringify(edits.effects.filter((effect) => effect.auto));
          if (before !== JSON.stringify(effects)) {
            await sql`UPDATE studio_scenes SET edits = ${json({ ...edits, effects: next })}, updated_at = now() WHERE id = ${scene.id}`;
            if (effects.length) report.effects = [...(report.effects ?? []), { sceneId: scene.id, position: scene.position, effects: effects.map((effect) => `${effect.effect} (${effect.why})`) }];
          }
        }
        start += length;
      }
    }

    // Flops: black, frozen or short takes.
    for (const [index, scene] of scenes.entries()) {
      if (!scene.takeKey || !scene.selectedTakeId) {
        report.flops.push({ sceneId: scene.id, position: scene.position, takeId: scene.selectedTakeId ?? '', reason: 'No finished take is picked' });
        continue;
      }
      const reason = await checkTake(scene.takeKey, durations[index]!, dir, `take-${index}`).catch(() => null);
      if (reason) report.flops.push({ sceneId: scene.id, position: scene.position, takeId: scene.selectedTakeId, reason });
    }
    report.totalSeconds = +durations.reduce((sum, value) => sum + value, 0).toFixed(2);

    // Song sync check (after the snaps were saved): every shot's slice of the song, lip sync first.
    const context = await songContext(projectId, { analyse: false }).catch(() => null);
    const plan = await syncPlan(projectId, songKey, context?.songStart ?? 0);
    report.sync = {
      continuous: plan.continuous,
      lipSyncShots: plan.shots.filter((shot) => shot.lipSync).length,
      lipSyncLocked: plan.shots.filter((shot) => shot.source === 'lip-sync take').length,
      shots: plan.shots.map((shot) => ({ sceneId: shot.sceneId, position: shot.position, lipSync: shot.lipSync, songFrom: shot.songFrom, drift: shot.drift, source: shot.source, note: shot.note })),
      skipped: plan.skipped,
    };
    await sql`UPDATE mv_projects SET polish = ${json(report)}, updated_at = now() WHERE project_id = ${projectId}`;
    return report;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
