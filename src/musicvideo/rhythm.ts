/**
 * The song's rhythm in detail, for the lyric video's 3D worlds: what actually hits and when.
 *
 *   bands  bass (kick, 808), mids (snare body, vocals, keys) and highs (hats, cymbals, air), 20 times a
 *          second, 0-99: the equalizer, the bass-driven camera and the shimmer follow the real song
 *   hits   drum-like onsets per band (spectral flux with an adaptive threshold): [time, band, strength]
 *          (band 0 = kick / bass, 1 = snare / mid, 2 = hat / high): flashes, pushes and sparkles land
 *          on the real hits, not just on the beat grid
 *
 * Computed on the server from the working mix (the browser can't read the bucket), cached with the
 * lyric video for that mix (mv_projects.lyric_video.rhythm). Pure DSP: no model, no cost.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg } from '../media/ffmpeg.js';
import { downloadToFile } from '../services/storage.service.js';
import { fft } from './analysis.js';

export const RHYTHM_VERSION = 1;
const RATE = 22050;
const SIZE = 1024;
const HOP = 512;
/** Band curves' frames per second. */
const FPS = 20;
/** Hz ranges of the three bands. */
const BANDS: [number, number][] = [
  [30, 120],
  [120, 2500],
  [4000, 10000],
];
/** Fewest frames between two hits of a band (≈ 139, 93, 70 ms). */
const GAP = [6, 4, 3];

export interface Rhythm {
  version: number;
  fps: number;
  low: number[];
  mid: number[];
  high: number[];
  /** [seconds, band 0-2, strength 0-99], time order. */
  hits: [number, number, number][];
}

function percentile(values: ArrayLike<number>, fraction: number): number {
  const sorted = Array.from(values).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] || 1;
}

/** The rhythm detail of the audio at `key` (a few seconds of CPU for a whole song). */
export async function analyseRhythm(key: string): Promise<Rhythm> {
  const dir = await mkdtemp(join(tmpdir(), 'mv-rhythm-'));
  try {
    const source = join(dir, 'song');
    const pcm = join(dir, 'song.f32');
    await downloadToFile(key, source);
    await ffmpeg(['-i', source, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', pcm]);
    const buffer = await readFile(pcm);
    const data = new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(buffer.byteLength / 4));
    return rhythmOf(data);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function rhythmOf(data: Float32Array): Rhythm {
  const frames = Math.max(0, Math.floor((data.length - SIZE) / HOP));
  const window = new Float64Array(SIZE).map((_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (SIZE - 1)));
  const binHz = RATE / SIZE;
  const ranges = BANDS.map(([low, high]) => [Math.max(1, Math.round(low / binHz)), Math.min(SIZE / 2 - 1, Math.round(high / binHz))] as const);
  const energy = BANDS.map(() => new Float64Array(frames));
  const flux = BANDS.map(() => new Float64Array(frames));
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  let previous = new Float64Array(SIZE / 2);
  let current = new Float64Array(SIZE / 2);
  for (let frame = 0; frame < frames; frame += 1) {
    const offset = frame * HOP;
    for (let index = 0; index < SIZE; index += 1) {
      re[index] = (data[offset + index] ?? 0) * window[index]!;
      im[index] = 0;
    }
    fft(re, im);
    for (let bin = 0; bin < SIZE / 2; bin += 1) current[bin] = Math.log1p(100 * Math.hypot(re[bin]!, im[bin]!));
    for (const [band, [from, to]] of ranges.entries()) {
      let sum = 0;
      let rise = 0;
      for (let bin = from; bin <= to; bin += 1) {
        sum += current[bin]!;
        if (frame > 0) {
          // SuperFlux: compare with the loudest neighbouring bin of the previous frame, so a note that
          // only glides (an 808 slide, vibrato) is not a new hit.
          const before = Math.max(previous[bin - 2] ?? 0, previous[bin - 1] ?? 0, previous[bin]!, previous[bin + 1] ?? 0, previous[bin + 2] ?? 0);
          rise += Math.max(0, current[bin]! - before);
        }
      }
      energy[band]![frame] = sum / (to - from + 1);
      flux[band]![frame] = rise / (to - from + 1);
    }
    [previous, current] = [current, previous];
  }

  // Band curves at FPS, 0-99 (each band against its own loud parts).
  const step = RATE / HOP / FPS;
  const curves = energy.map((values) => {
    const top = percentile(values, 0.98);
    const out: number[] = [];
    for (let at = 0; at < frames; at += step) {
      let sum = 0;
      let count = 0;
      for (let frame = Math.floor(at); frame < Math.min(frames, Math.floor(at + step)); frame += 1) {
        sum += values[frame]!;
        count += 1;
      }
      out.push(Math.min(99, Math.round(((count ? sum / count : 0) / top) * 99)));
    }
    return out;
  });

  // Hits: local maxima of the flux above an adaptive threshold (the local average + a margin).
  interface Candidate {
    time: number;
    band: number;
    /** The raw flux (compared within a band; never clipped). */
    value: number;
  }
  let found: Candidate[] = [];
  const reach = 10;
  for (const [band, values] of flux.entries()) {
    let mean = 0;
    for (const value of values) mean += value;
    mean /= Math.max(1, values.length);
    let spread = 0;
    for (const value of values) spread += (value - mean) ** 2;
    spread = Math.sqrt(spread / Math.max(1, values.length));
    let last = -Infinity;
    for (let frame = 2; frame < values.length - 2; frame += 1) {
      const value = values[frame]!;
      if (value < values[frame - 1]! || value < values[frame - 2]! || value <= values[frame + 1]! || value < values[frame + 2]!) continue;
      let local = 0;
      let count = 0;
      for (let other = Math.max(0, frame - reach); other <= Math.min(values.length - 1, frame + reach); other += 1) {
        local += values[other]!;
        count += 1;
      }
      local /= count;
      if (value < local * 1.45 + spread * 0.35) continue;
      if (frame - last < GAP[band]!) continue;
      last = frame;
      // The time of the window's centre (where the onset sits when the flux peaks).
      found.push({ time: +((frame * HOP + SIZE / 2) / RATE).toFixed(3), band, value });
    }
  }
  // A kick's click and a hat's sizzle reach the mids too. A mid hit right on a kick (or a hat) is that
  // leak unless it is clearly louder than this song's usual leak: so a clap on a four-on-the-floor kick
  // (house, amapiano) stays a snare, while the click of every kick does not become one.
  const kicks = found.filter((hit) => hit.band === 0);
  const hats = found.filter((hit) => hit.band === 2);
  const near = (list: Candidate[], time: number): boolean => list.some((other) => Math.abs(other.time - time) < 0.04);
  // The usual leak: low in the spread (when half the kicks carry a clap, the median would be a clap).
  const usual = (values: number[]): number => (values.length ? values.slice().sort((a, b) => a - b)[Math.floor(values.length * 0.35)]! : 0);
  const mids = found.filter((hit) => hit.band === 1);
  const onKicks = mids.filter((hit) => near(kicks, hit.time)).map((hit) => hit.value);
  const onHats = mids.filter((hit) => near(hats, hit.time)).map((hit) => hit.value);
  // With few coinciding hits there is no "usual leak" to compare with: keep them.
  const kickLeak = onKicks.length >= 4 ? usual(onKicks) * 1.35 : 0;
  const hatLeak = onHats.length >= 4 ? usual(onHats) * 1.35 : 0;
  found = found.filter((hit) => hit.band !== 1 || !((near(kicks, hit.time) && hit.value < kickLeak) || (near(hats, hit.time) && hit.value < hatLeak)));

  // Strength 0-99 against each band's loudest hits (not clipped flat: a big hit stays bigger).
  const tops = [0, 1, 2].map((band) => percentile(found.filter((hit) => hit.band === band).map((hit) => hit.value), 0.95));
  let hits: [number, number, number][] = found.sort((a, b) => a.time - b.time).map((hit) => [hit.time, hit.band, Math.min(99, Math.round((hit.value / (tops[hit.band] || 1)) * 90))]);
  // A cap for very dense songs: the strongest hits stay.
  if (hits.length > 5000) hits = hits.slice().sort((a, b) => b[2] - a[2]).slice(0, 5000).sort((a, b) => a[0] - b[0]);
  return { version: RHYTHM_VERSION, fps: FPS, low: curves[0]!, mid: curves[1]!, high: curves[2]!, hits };
}
