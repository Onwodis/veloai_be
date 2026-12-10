/**
 * How the song FEELS, moment by moment: the emotion, the energy, how danceable it is, and the moments
 * a music video cuts to (builds, drops, breakdowns, peaks). Feeds the director's song map (scenes are
 * written to the emotion), every shot's prompt (performance, camera and light follow the feeling and
 * hit the drop) and the director's transitions (studio/service.ts rhythmAt, studio/cinema.ts,
 * musicvideo/polish.ts).
 *
 *   features   Meyda (MIT) per audio frame: RMS, spectral centroid (brightness), spectral flatness
 *              (noise / distortion), chroma, MFCC, amplitude spectrum; spectral flux and the
 *              low-band (kick / 808) flux computed here from the spectrum
 *   arousal    energy within the song + onset density + brightness + tempo, with absolute anchors
 *              (onsets per second, centroid in Hz, BPM) so a quiet ballad never reads as euphoric
 *   valence    local major / minor (chroma against the Krumhansl profiles over ±4 s), brightness,
 *              tempo, less for noisy / distorted spectra (the Russell circumplex, music-emotion style)
 *   mood       the arousal / valence quadrant, three levels each way (euphoric … melancholic)
 *   dance      pulse clarity (autocorrelation of the onset envelope at the beat), the kick's
 *              regularity and the tempo's closeness to dance range
 *   moments    drops (a jump in energy, on the downbeat), builds (rising into a drop), breakdowns
 *              (the music falling away), peaks (the most intense stretch), drum rolls (drumRolls:
 *              a run of snare / tom hits far denser than the groove around it, landing on a bar line)
 *
 * Pure DSP over the decoded PCM: no model, no cost; cached with the analysis (analysis.ts).
 * essentia.js can plug in as a second engine (its models) if its AGPL licence is accepted.
 */
import MeydaImport from 'meyda';

// Meyda ships CommonJS with ESM-style typings: under NodeNext the types put the API on `.default`,
// while Node hands the API itself to a default import. Take whichever is there.
type MeydaApi = typeof MeydaImport.default;
const Meyda = ((MeydaImport as unknown as { default?: MeydaApi }).default ?? (MeydaImport as unknown as MeydaApi));

export const FEEL_RATE = 22050;
const SIZE = 1024;
const HOP = 1024;
/** Curves are 0.5 s windows, like the energy curve. */
const WINDOW = 0.5;

export const MOODS = ['euphoric', 'driving', 'intense', 'uplifting', 'steady', 'brooding', 'tender', 'reflective', 'melancholic'] as const;
export type Mood = (typeof MOODS)[number];
export type MomentKind = 'build' | 'drop' | 'breakdown' | 'peak' | 'roll';

export interface SongFeel {
  engine: string;
  /** 0-1 per 0.5 s window. */
  arousal: number[];
  valence: number[];
  /** Spectral brightness, 0-1. */
  brightness: number[];
  /** Onsets per second, 0-1 (4+ a second = 1). */
  pulse: number[];
  /** The whole song. */
  mood: Mood;
  arousalMean: number;
  valenceMean: number;
  danceability: number;
  /** Per section of the analysis (same order and times). */
  sections: { start: number; end: number; mood: Mood; arousal: number; valence: number; danceability: number }[];
  /** Song seconds; a build runs from `time` to `until`; a roll from its first hit to where it lands (`until`), `rate` hits a second. */
  moments: { time: number; kind: MomentKind; strength: number; until?: number; rate?: number }[];
}

const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const clamp = (value: number, low = 0, high = 1): number => Math.min(high, Math.max(low, Number.isFinite(value) ? value : low));
const r2 = (value: number): number => +clamp(value).toFixed(2);
const mean = (values: readonly number[]): number => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

function correlate(a: readonly number[], b: readonly number[]): number {
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let dbb = 0;
  for (let i = 0; i < a.length; i += 1) {
    num += (a[i]! - ma) * (b[i]! - mb);
    da += (a[i]! - ma) ** 2;
    dbb += (b[i]! - mb) ** 2;
  }
  return num / Math.sqrt(da * dbb || 1);
}

/** −1 (clearly minor) … +1 (clearly major) for a chroma vector. */
function modeScore(chroma: readonly number[]): number {
  if (chroma.reduce((sum, value) => sum + value, 0) <= 1e-6) return 0;
  let major = -1;
  let minor = -1;
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const rotated = chroma.map((_, index) => chroma[(index + tonic) % 12]!);
    major = Math.max(major, correlate(rotated, MAJOR));
    minor = Math.max(minor, correlate(rotated, MINOR));
  }
  return clamp((major - minor) * 4, -1, 1);
}

/** Moving average over ±`radius` windows. */
function smooth(values: readonly number[], radius: number): number[] {
  return values.map((_, index) => mean(values.slice(Math.max(0, index - radius), index + radius + 1)));
}

/** The p-th percentile. */
function percentile(values: readonly number[], p: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))]!;
}

export function moodOf(arousal: number, valence: number): Mood {
  if (arousal >= 0.62) return valence >= 0.56 ? 'euphoric' : valence <= 0.44 ? 'intense' : 'driving';
  if (arousal >= 0.38) return valence >= 0.56 ? 'uplifting' : valence <= 0.44 ? 'brooding' : 'steady';
  return valence >= 0.56 ? 'tender' : valence <= 0.44 ? 'melancholic' : 'reflective';
}

/** Drum rolls: snare / tom band, finer frames than the feel (≈ 12 ms), so 32nd-note rolls resolve. */
const ROLL_SIZE = 512;
const ROLL_HOP = 256;
const ROLL_BAND: [number, number] = [120, 2800];
/** Beat subdivisions a roll is played on: 8th triplets are too slow; 16ths, 16th triplets, 32nds, 32nd triplets. */
const ROLL_GRID = [1 / 4, 1 / 6, 1 / 8, 1 / 12];

export interface DrumRoll {
  /** First hit and where it lands (the bar line it runs into), song seconds. */
  time: number;
  until: number;
  /** Hits per second in the roll. */
  rate: number;
  strength: number;
}

/** Median of a small window (copied, sorted). */
function medianOf(values: Float32Array, scratch: Float32Array, count: number): number {
  const window = scratch.subarray(0, count);
  window.set(values.subarray(0, count));
  window.sort();
  return window[count >> 1]!;
}

/**
 * Drum rolls and fills, as a drummer or an editor hears them:
 *
 *   percussive   only the drum part of the sound counts: a light harmonic / percussive separation
 *                (median filtering across time vs across frequency) strips vocals, synths, pads and
 *                arpeggios before onsets are picked, in the snare / tom band
 *   on the grid  at least 6 hits evenly spaced on a 16th, 16th triplet, 32nd or 32nd triplet of the
 *                tempo (loose syllables and ad-libs are not)
 *   lands        it runs into a bar line (the downbeat after its last hit)
 *   a fill       it breaks the pattern: the same burst a bar or two before / after means it is part of
 *                the groove (a talking drum, a tom pattern), not a roll
 *
 * These are the moments an editor hits with a transition or a burst of effects.
 */
export function drumRolls(data: Float32Array, rhythm: { bpm: number | null; downbeats: number[]; beats?: number[] }): DrumRoll[] {
  Meyda.bufferSize = ROLL_SIZE;
  Meyda.sampleRate = FEEL_RATE;
  const fps = FEEL_RATE / ROLL_HOP;
  const frames = Math.max(0, Math.floor((data.length - ROLL_SIZE) / ROLL_HOP) + 1);
  const binHz = FEEL_RATE / ROLL_SIZE;
  const low = Math.max(1, Math.round(ROLL_BAND[0] / binHz));
  const high = Math.min(ROLL_SIZE / 2 - 1, Math.round(ROLL_BAND[1] / binHz));
  const bins = high - low + 1;
  if (frames < 8 || bins < 4) return [];

  // The band's magnitude spectrogram.
  const mags = new Float32Array(frames * bins);
  const frame = new Float32Array(ROLL_SIZE);
  for (let index = 0; index < frames; index += 1) {
    frame.set(data.subarray(index * ROLL_HOP, index * ROLL_HOP + ROLL_SIZE));
    const spectrum = (Meyda.extract(['amplitudeSpectrum'], frame) as { amplitudeSpectrum?: Float32Array } | null)?.amplitudeSpectrum;
    if (spectrum) mags.set(spectrum.subarray(low, high + 1), index * bins);
  }

  // Harmonic / percussive split: sustained (harmonic) energy is smooth across time, a hit is smooth
  // across frequency. Soft mask P² / (P² + H²) keeps the drums.
  const HALF_T = 4; // ±46 ms
  const HALF_F = 6; // ±260 Hz
  const scratch = new Float32Array(Math.max(2 * HALF_T + 1, 2 * HALF_F + 1));
  const column = new Float32Array(frames);
  const harmonic = new Float32Array(frames * bins);
  for (let bin = 0; bin < bins; bin += 1) {
    for (let index = 0; index < frames; index += 1) column[index] = mags[index * bins + bin]!;
    for (let index = 0; index < frames; index += 1) {
      const from = Math.max(0, index - HALF_T);
      const to = Math.min(frames, index + HALF_T + 1);
      harmonic[index * bins + bin] = medianOf(column.subarray(from, to), scratch, to - from);
    }
  }
  const flux = new Float64Array(frames);
  const share = new Float64Array(frames);
  const level = new Float64Array(frames);
  let previous: Float32Array | null = null;
  const percussive = new Float32Array(bins);
  for (let index = 0; index < frames; index += 1) {
    const row = mags.subarray(index * bins, (index + 1) * bins);
    let total = 0;
    let drums = 0;
    for (let bin = 0; bin < bins; bin += 1) {
      const from = Math.max(0, bin - HALF_F);
      const to = Math.min(bins, bin + HALF_F + 1);
      const p = medianOf(row.subarray(from, to), scratch, to - from);
      const h = harmonic[index * bins + bin]!;
      const mask = (p * p) / (p * p + h * h + 1e-12);
      percussive[bin] = row[bin]! * mask;
      total += row[bin]!;
      drums += percussive[bin]!;
    }
    let rise = 0;
    if (previous) for (let bin = 0; bin < bins; bin += 1) {
      const step = Math.log1p(percussive[bin]!) - Math.log1p(previous[bin]!);
      if (step > 0) rise += step;
    }
    flux[index] = rise;
    share[index] = total > 0 ? drums / total : 0;
    level[index] = drums;
    previous = Float32Array.from(percussive);
  }

  // Hits: percussive-flux peaks over a local adaptive threshold, where the drums carry the frame.
  const fluxMean = mean(Array.from(flux));
  const reach = Math.max(3, Math.round(fps * 0.25));
  const hits: number[] = [];
  const hitLevel: number[] = [];
  for (let index = 1; index < frames - 1; index += 1) {
    const value = flux[index]!;
    if (value <= flux[index - 1]! || value < flux[index + 1]!) continue;
    const local = Array.from(flux.subarray(Math.max(0, index - reach), Math.min(frames, index + reach + 1))).sort((a, b) => a - b);
    const threshold = local[Math.floor(local.length / 2)]! * 1.5 + fluxMean * 0.3;
    const drumsCarry = Math.max(share[index]!, share[Math.min(frames - 1, index + 1)]!) >= 0.4;
    if (value > threshold && drumsCarry && (!hits.length || index / fps - hits.at(-1)! > 0.04)) {
      hits.push(index / fps);
      hitLevel.push(level[index]!);
    }
  }

  const beat = rhythm.bpm && rhythm.bpm >= 40 && rhythm.bpm <= 240 ? 60 / rhythm.bpm : null;
  const barGaps = rhythm.downbeats.slice(1).map((time, index) => time - rhythm.downbeats[index]!).filter((gap) => gap > 0.8 && gap < 6);
  const bar = barGaps.length ? percentile(barGaps, 0.5) : beat ? beat * 4 : 2.4;
  // A 16th note (with some swing) or faster, at any tempo.
  const maxGap = beat ? clamp((beat / 4) * 1.35, 0.06, 0.3) : 0.16;
  /** Hits in [from, to] shifted by `shift`, and how many line up with the roll's own. */
  const echo = (own: readonly number[], shift: number): boolean => {
    const from = own[0]! + shift - 0.05;
    const to = own.at(-1)! + shift + 0.05;
    const there = hits.filter((time) => time >= from && time <= to);
    if (there.length < own.length * 0.7) return false;
    const matched = own.filter((time) => there.some((other) => Math.abs(other - (time + shift)) <= 0.045)).length;
    return matched >= own.length * 0.6;
  };

  const rolls: DrumRoll[] = [];
  let start = 0;
  for (let index = 1; index <= hits.length; index += 1) {
    if (index < hits.length && hits[index]! - hits[index - 1]! <= maxGap) continue;
    const own = hits.slice(start, index);
    const count = own.length;
    const from = own[0]!;
    const to = own.at(-1)!;
    const span = to - from;
    start = index;
    if (count < 6 || span < 0.3 || span > Math.min(4.5, bar * 2 + 0.1)) continue;
    const rate = (count - 1) / span;
    if (rate < 4) continue;

    // Evenly spaced on a subdivision of the beat (or, without a tempo, simply even).
    const gaps = own.slice(1).map((time, i) => time - own[i]!);
    let grid: number;
    if (beat) {
      const onGrid = gaps.filter((gap) => ROLL_GRID.some((part) => Math.abs(gap - beat * part) <= beat * part * 0.24)).length;
      grid = onGrid / gaps.length;
      if (grid < 0.7) continue;
    } else {
      const m = mean(gaps);
      const cv = Math.sqrt(mean(gaps.map((gap) => (gap - m) ** 2))) / Math.max(1e-6, m);
      if (cv > 0.3) continue;
      grid = 1 - cv;
    }

    // Lands on the bar line it runs into.
    const landing = rhythm.downbeats.find((time) => time >= to - 0.12 && time <= to + Math.max(0.45, maxGap * 3));
    if (landing === undefined && (rhythm.downbeats.length > 4 || count < 8)) continue;

    // A fill breaks the pattern; the same burst a bar or two away is the groove itself.
    const repeats = [-2, -1, 1, 2].filter((k) => echo(own, k * bar)).length;
    if (repeats >= 2) continue;

    const before = hits.filter((time) => time >= from - 6 && time < from - 0.2).length / Math.max(1, Math.min(5.8, from - 0.2));
    const third = Math.max(1, Math.floor(count / 3));
    const levels = hitLevel.slice(index - count, index);
    const rising = mean(levels.slice(-third)) / Math.max(1e-9, mean(levels.slice(0, third)));
    const strength = r2(0.3 * grid + 0.2 * clamp((rate / Math.max(1, before) - 1) / 1.5) + 0.2 * clamp((rising - 0.8) / 1.2) + 0.15 * (repeats === 0 ? 1 : 0.4) + (landing !== undefined ? 0.15 : 0));
    const until = landing !== undefined ? Math.max(landing, to) : to + maxGap;
    if (!rolls.length || from - rolls.at(-1)!.until > 1) rolls.push({ time: +from.toFixed(2), until: +until.toFixed(2), rate: +rate.toFixed(1), strength });
  }
  return rolls;
}

/** Pulse clarity of an onset envelope at the beat lag (0-1). */
function pulseClarity(onset: readonly number[], lag: number): number {
  if (lag < 2 || onset.length < lag * 4) return 0;
  const m = mean(onset);
  const centred = onset.map((value) => value - m);
  const at = (shift: number): number => {
    let sum = 0;
    for (let i = shift; i < centred.length; i += 1) sum += centred[i]! * centred[i - shift]!;
    return sum / (centred.length - shift);
  };
  const zero = at(0) || 1;
  // The beat (best of lag ±1, against tempo drift) and the half bar.
  const beat = Math.max(at(lag - 1), at(lag), at(lag + 1));
  const twice = Math.max(at(lag * 2 - 1), at(lag * 2), at(lag * 2 + 1));
  return clamp((0.65 * beat + 0.35 * twice) / zero / 0.6);
}

/**
 * The song's feel from mono PCM at FEEL_RATE. `rhythm` is the analysis already made (tempo, beats,
 * bars, key, sections), so this adds to it without repeating it.
 */
export function songFeel(
  data: Float32Array,
  rhythm: { bpm: number | null; downbeats: number[]; beats?: number[]; key: { mode: 'major' | 'minor' } | null; sections: { start: number; end: number }[] },
): SongFeel {
  Meyda.bufferSize = SIZE;
  Meyda.sampleRate = FEEL_RATE;
  const fps = FEEL_RATE / HOP;
  const frames = Math.max(0, Math.floor((data.length - SIZE) / HOP) + 1);
  const binHz = FEEL_RATE / SIZE;
  const lowBins = Math.max(2, Math.round(150 / binHz));
  const rms = new Float64Array(frames);
  const centroid = new Float64Array(frames);
  const flatness = new Float64Array(frames);
  const flux = new Float64Array(frames);
  const lowFlux = new Float64Array(frames);
  const chroma: number[][] = [];
  let previous: Float32Array | null = null;
  const frame = new Float32Array(SIZE);
  for (let index = 0; index < frames; index += 1) {
    frame.set(data.subarray(index * HOP, index * HOP + SIZE));
    const out = Meyda.extract(['rms', 'spectralCentroid', 'spectralFlatness', 'chroma', 'amplitudeSpectrum'], frame) as {
      rms: number;
      spectralCentroid: number;
      spectralFlatness: number;
      chroma: number[];
      amplitudeSpectrum: Float32Array;
    } | null;
    if (!out) {
      chroma.push(new Array(12).fill(0));
      continue;
    }
    rms[index] = out.rms || 0;
    centroid[index] = Number.isFinite(out.spectralCentroid) ? out.spectralCentroid * binHz : 0;
    flatness[index] = Number.isFinite(out.spectralFlatness) ? out.spectralFlatness : 0;
    chroma.push(out.chroma.map((value) => (Number.isFinite(value) ? value * (out.rms || 0) : 0)));
    const spectrum = out.amplitudeSpectrum;
    if (previous) {
      let total = 0;
      let low = 0;
      for (let bin = 1; bin < spectrum.length; bin += 1) {
        const rise = Math.log1p(spectrum[bin]!) - Math.log1p(previous[bin]!);
        if (rise > 0) {
          total += rise;
          if (bin <= lowBins) low += rise;
        }
      }
      flux[index] = total;
      lowFlux[index] = low;
    }
    previous = Float32Array.from(spectrum);
  }

  // Onsets: flux peaks over an adaptive threshold (local median × 1.4 + a floor).
  const fluxMean = mean(Array.from(flux));
  const onsetTimes: number[] = [];
  const reach = Math.max(2, Math.round(fps * 0.5));
  for (let index = 1; index < frames - 1; index += 1) {
    const value = flux[index]!;
    if (value <= flux[index - 1]! || value < flux[index + 1]!) continue;
    const local = Array.from(flux.subarray(Math.max(0, index - reach), Math.min(frames, index + reach + 1))).sort((a, b) => a - b);
    const threshold = local[Math.floor(local.length / 2)]! * 1.4 + fluxMean * 0.25;
    if (value > threshold && (!onsetTimes.length || index / fps - onsetTimes.at(-1)! > 0.09)) onsetTimes.push(index / fps);
  }

  // 0.5 s windows.
  const count = Math.max(1, Math.ceil(data.length / FEEL_RATE / WINDOW));
  const pick = (values: Float64Array, w: number): number[] => {
    const from = Math.floor((w * WINDOW * fps));
    const to = Math.max(from + 1, Math.floor(((w + 1) * WINDOW * fps)));
    return Array.from(values.subarray(Math.min(from, frames), Math.min(to, frames)));
  };
  const loud = Array.from({ length: count }, (_, w) => mean(pick(rms, w)));
  const loudLow = percentile(loud, 0.05);
  const loudHigh = Math.max(loudLow + 1e-6, percentile(loud, 0.95));
  const energy = smooth(loud.map((value) => clamp((value - loudLow) / (loudHigh - loudLow))), 1);
  const brightness = Array.from({ length: count }, (_, w) => clamp((mean(pick(centroid, w)) - 700) / 2600));
  const noise = Array.from({ length: count }, (_, w) => clamp(mean(pick(flatness, w)) / 0.35));
  let cursor = 0;
  const density = Array.from({ length: count }, (_, w) => {
    let hits = 0;
    const end = (w + 1) * WINDOW;
    while (cursor < onsetTimes.length && onsetTimes[cursor]! < end) {
      hits += 1;
      cursor += 1;
    }
    return hits;
  });
  // Onsets per second over ±1 s, 4 a second = 1.
  const pulse = smooth(density, 2).map((hits) => clamp(hits / WINDOW / 4));
  const tempoFactor = rhythm.bpm ? clamp((rhythm.bpm - 70) / 80) : 0.5;
  const keyLift = rhythm.key?.mode === 'major' ? 0.05 : rhythm.key?.mode === 'minor' ? -0.05 : 0;

  // Local mode: chroma over ±4 s.
  const windowChroma = Array.from({ length: count }, (_, w) => {
    const from = Math.floor(Math.max(0, (w - 8) * WINDOW * fps));
    const to = Math.min(frames, Math.floor((w + 9) * WINDOW * fps));
    const sum = new Array<number>(12).fill(0);
    for (let index = from; index < to; index += 1) for (let pitch = 0; pitch < 12; pitch += 1) sum[pitch]! += chroma[index]?.[pitch] ?? 0;
    return sum;
  });
  const modes = windowChroma.map(modeScore);

  const arousal = smooth(
    energy.map((value, w) => 0.32 * value + 0.25 * pulse[w]! + 0.18 * brightness[w]! + 0.25 * tempoFactor),
    1,
  ).map(r2);
  const valence = smooth(
    modes.map((mode, w) => 0.5 + keyLift + 0.26 * mode + 0.12 * (brightness[w]! - 0.5) + 0.1 * (tempoFactor - 0.5) - 0.12 * (noise[w]! - 0.4)),
    2,
  ).map(r2);

  // Danceability: pulse clarity of the onset and kick envelopes at the beat, tempo in dance range.
  const lag = rhythm.bpm ? Math.round((fps * 60) / rhythm.bpm) : 0;
  const danceOf = (fromSec: number, toSec: number): number => {
    const from = Math.max(0, Math.floor(fromSec * fps));
    const to = Math.min(frames, Math.ceil(toSec * fps));
    if (!lag || to - from < lag * 6) return 0.3;
    const clarity = pulseClarity(Array.from(flux.subarray(from, to)), lag);
    const kick = pulseClarity(Array.from(lowFlux.subarray(from, to)), lag);
    const sweet = 1 - clamp(Math.abs((rhythm.bpm ?? 118) - 118) / 55);
    return r2(0.45 * clarity + 0.3 * kick + 0.25 * sweet);
  };
  const seconds = data.length / FEEL_RATE;
  const danceability = danceOf(0, seconds);

  const sections = rhythm.sections.map((section) => {
    const from = Math.max(0, Math.floor(section.start / WINDOW));
    const to = Math.max(from + 1, Math.min(count, Math.ceil(section.end / WINDOW)));
    const a = mean(arousal.slice(from, to));
    const v = mean(valence.slice(from, to));
    return { start: section.start, end: section.end, mood: moodOf(a, v), arousal: r2(a), valence: r2(v), danceability: danceOf(section.start, section.end) };
  });

  // Moments, on the energy curve (1 s either side), snapped to the nearest downbeat within ±0.6 s.
  const snap = (time: number): number => {
    const near = rhythm.downbeats.reduce<number | null>((best, beat) => (Math.abs(beat - time) <= 0.6 && (best === null || Math.abs(beat - time) < Math.abs(best - time)) ? beat : best), null);
    return +(near ?? time).toFixed(2);
  };
  const moments: SongFeel['moments'] = [];
  const spaced = (time: number, gap: number): boolean => moments.every((moment) => Math.abs(moment.time - time) >= gap);
  for (let w = 4; w < count - 4; w += 1) {
    const before = mean(energy.slice(w - 4, w));
    const after = mean(energy.slice(w, w + 4));
    const delta = after - before;
    const time = w * WINDOW;
    if (delta >= 0.22 && after >= 0.55 && spaced(time, 8)) {
      const at = snap(time);
      moments.push({ time: at, kind: 'drop', strength: r2(delta * 2) });
      // A build: the energy (or the onsets) rising over the 4-12 s before it.
      const lookback = Math.min(w, 24);
      const head = mean(arousal.slice(w - lookback, w - lookback + 4));
      const tail = mean(arousal.slice(w - 4, w));
      if (lookback >= 8 && tail - head >= 0.08) moments.push({ time: snap(time - lookback * WINDOW), kind: 'build', strength: r2((tail - head) * 4), until: at });
    } else if (delta <= -0.28 && spaced(time, 8)) {
      moments.push({ time: snap(time), kind: 'breakdown', strength: r2(-delta * 2) });
    }
  }
  // The most intense stretches (≥ 4 s above the 90th percentile of arousal), at most two.
  const high = percentile(arousal, 0.9);
  const peaks: { time: number; until: number; level: number }[] = [];
  for (let w = 0; w < count; ) {
    if (arousal[w]! < high || high < 0.5) {
      w += 1;
      continue;
    }
    const from = w;
    while (w < count && arousal[w]! >= high - 0.03) w += 1;
    if ((w - from) * WINDOW >= 4) peaks.push({ time: from * WINDOW, until: w * WINDOW, level: mean(arousal.slice(from, w)) });
  }
  for (const peak of peaks.sort((a, b) => b.level - a.level).slice(0, 2)) moments.push({ time: snap(peak.time), kind: 'peak', strength: r2(peak.level), until: +peak.until.toFixed(2) });
  for (const roll of drumRolls(data, rhythm)) moments.push({ time: roll.time, kind: 'roll', strength: roll.strength, until: roll.until, rate: roll.rate });
  moments.sort((a, b) => a.time - b.time);

  const arousalMean = r2(mean(arousal));
  const valenceMean = r2(mean(valence));
  return {
    engine: 'meyda 5.6 + in-house DSP',
    arousal,
    valence,
    brightness: brightness.map(r2),
    pulse: pulse.map(r2),
    mood: moodOf(arousalMean, valenceMean),
    arousalMean,
    valenceMean,
    danceability,
    sections,
    moments,
  };
}

/** The feel under a stretch of the song (song seconds): what a shot plays to. */
export function feelAt(feel: SongFeel | null | undefined, start: number, duration: number) {
  if (!feel?.arousal.length) return undefined;
  const from = Math.max(0, Math.floor(start / WINDOW));
  const to = Math.max(from + 1, Math.min(feel.arousal.length, Math.ceil((start + duration) / WINDOW)));
  const arousal = mean(feel.arousal.slice(from, to));
  const valence = mean(feel.valence.slice(from, to));
  const first = mean(feel.arousal.slice(from, Math.min(to, from + 3)));
  const last = mean(feel.arousal.slice(Math.max(from, to - 3), to));
  const section = feel.sections.find((item) => start + duration / 2 >= item.start && start + duration / 2 < item.end);
  // The moment inside the shot (a build that ends in it, or reaches across it, counts).
  const moment = feel.moments.find(
    (item) => (item.time >= start - 0.05 && item.time < start + duration - 0.3) || ((item.kind === 'build' || item.kind === 'roll') && item.until !== undefined && item.until > start + 0.5 && item.time < start + duration),
  );
  return {
    mood: moodOf(arousal, valence),
    arousal: r2(arousal),
    valence: r2(valence),
    danceability: section?.danceability ?? feel.danceability,
    trend: last - first >= 0.12 ? ('rising' as const) : first - last >= 0.12 ? ('falling' as const) : ('steady' as const),
    ...(moment ? { moment: { kind: moment.kind, at: +Math.max(0, moment.time - start).toFixed(2), ...(moment.until !== undefined ? { until: +Math.max(0, moment.until - start).toFixed(2) } : {}) } } : {}),
  };
}
export type ShotFeel = NonNullable<ReturnType<typeof feelAt>>;
