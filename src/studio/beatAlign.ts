/**
 * Beat alignment for groove shots (dancing, vibing, playing an instrument) that are not lip-synced.
 *
 * Video models move "to a beat", rarely to THIS song's beats. A rendered clip is usually a little
 * longer than its scene, so where the scene starts inside the clip is free: we pick the start
 * (trim-in, 0 to 0.6 s) that puts the clip's movement accents (steps, hits, strums, head nods) on
 * the song's beats under the scene.
 *
 *   motion    per-frame motion energy = mean brightness of the difference between frames (ffmpeg
 *             tblend + signalstats on a small greyscale copy)
 *   accents   the rises in motion energy (a hit is motion starting, not motion going on)
 *   score     for each trim-in candidate, the accents found at the beat times (±1 frame), the
 *             downbeats counting double
 *   decide    the best start only when it beats "no trim" by 15% or more; otherwise nothing changes
 * Lip-synced shots are never moved (the mouth is timed to the song already).
 */
import { ffmpegLog, probe } from '../media/ffmpeg.js';
import { logger } from '../utils/logger.js';

const MAX_SHIFT = 0.6;
const MIN_GAIN = 0.15;

/** Motion energy per frame, with the frame rate the numbers are at. */
async function motionEnergy(file: string): Promise<{ fps: number; values: number[] }> {
  const log = await ffmpegLog(['-i', file, '-an', '-vf', 'fps=30,scale=160:-2,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-']);
  const values: number[] = [];
  for (const match of log.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)) values.push(Number(match[1]));
  return { fps: 30, values };
}

/** Rising edges of the motion curve, smoothed a touch and scaled 0-1. */
function accentsOf(values: number[]): number[] {
  const smooth = values.map((value, index) => (value + (values[index - 1] ?? value) + (values[index + 1] ?? value)) / 3);
  const rises = smooth.map((value, index) => Math.max(0, value - (smooth[index - 1] ?? value)));
  const peak = Math.max(1e-6, ...rises);
  return rises.map((value) => value / peak);
}

export interface BeatAlignment {
  /** Seconds to start into the clip. */
  trimIn: number;
  /** How much better the accents land than with no trim (0.2 = 20%). */
  gain: number;
}

/**
 * The trim-in that lands this clip's movement on the beats (offsets from the scene start), or null
 * when the clip has no room, too few beats, or no start is clearly better. Never throws.
 */
export async function beatAlign(input: { video: string; sceneSeconds: number; beats: number[]; downbeats?: number[] | undefined }): Promise<BeatAlignment | null> {
  try {
    const beats = input.beats.filter((beat) => beat >= 0 && beat < input.sceneSeconds);
    if (beats.length < 3) return null;
    const { durationSec } = await probe(input.video);
    const slack = Math.min(MAX_SHIFT, (durationSec || 0) - input.sceneSeconds);
    if (slack < 0.1) return null;
    const { fps, values } = await motionEnergy(input.video);
    if (values.length < fps) return null;
    const accents = accentsOf(values);
    const downs = new Set((input.downbeats ?? []).map((beat) => Math.round(beat * fps)));
    const at = (frame: number): number => Math.max(accents[frame - 1] ?? 0, accents[frame] ?? 0, accents[frame + 1] ?? 0);
    const score = (shift: number): number =>
      beats.reduce((sum, beat) => {
        const frame = Math.round((beat + shift) * fps);
        return sum + at(frame) * (downs.has(Math.round(beat * fps)) ? 2 : 1);
      }, 0);
    const base = score(0);
    let best = { shift: 0, value: base };
    for (let frame = 1; frame / fps <= slack; frame += 1) {
      const value = score(frame / fps);
      if (value > best.value) best = { shift: frame / fps, value };
    }
    const gain = base > 0 ? best.value / base - 1 : best.value > 0 ? 1 : 0;
    if (best.shift === 0 || gain < MIN_GAIN) return null;
    return { trimIn: +best.shift.toFixed(3), gain: +gain.toFixed(2) };
  } catch (error) {
    logger.warn({ err: error }, 'beat alignment skipped');
    return null;
  }
}
