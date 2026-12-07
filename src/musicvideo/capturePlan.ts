/**
 * Performance capture, the pure parts (no database, no ffmpeg, no AI):
 *
 *   planParts()        the song cut into takes a singer can do in one go: consecutive sung lines,
 *                      up to ~30 s, broken at long instrumental gaps, each with a short count-in
 *   phraseLines()      the lyrics' lines as SUNG PHRASES (phrases.ts, as the lyric video): a lyric
 *                      "line" is often a whole verse (the artist's breaks flattened to double
 *                      spaces), shown as one wall of words; a phrase is one breath, in the lyrics'
 *                      own words (never the transcription's guesses), timed to the singer
 *   expectedVoicing()  when, in a part, the words are heard (from the word timings, else the lines)
 *   voicingMatch()     the singer's mic level against that: how well they sang in time, how late or
 *                      early, and whether the song is leaking into the mic (no headphones)
 *   lineTimings()      each line on its own: a take can be on time overall while one line rushes
 *                      or drags (the coaching names that line; its still is taken where it was sung)
 *   lineMatch()        which captured lines a scene sings (by their words, so later cuts to the
 *                      mix do not break it)
 *   mouthMatch()       the singer's MOUTH (read from their face in the browser while they sang)
 *                      against when the words are heard: lip timing that needs no microphone
 *   lineMouths()       per line and per word: how wide the jaw opened, the lips rounded or pressed,
 *                      the best moment to take a still, and whether the words were mumbled
 */

import { phrasesOf } from './phrases.js';

export interface CaptureWord {
  w: string;
  s: number;
  e: number;
}

export interface CaptureLine {
  text: string;
  start: number;
  end: number;
  words?: CaptureWord[] | null;
  /** The project's lyrics line this phrase is part of (lyric fixes are applied there). */
  source?: number | null;
}

export interface CapturePart {
  index: number;
  /** Song time the recording starts at (count-in included) and ends at. */
  from: number;
  to: number;
  lines: CaptureLine[];
}

/** The longest part a singer records in one go. */
export const PART_MAX = 30;
/** A gap this long (instrumental) starts a new part. */
const GAP_BREAK = 4;
/** Seconds of music before the first word (the count-in). */
export const LEAD_IN = 2.5;
const TAIL = 1;

/** A line too long to read at a glance (a verse in one line): shown as its phrases instead. */
export const isWall = (line: CaptureLine): boolean => line.text.trim().split(/\s+/).length > 9 || line.text.trim().length > 46 || /\S\s{2,}\S/.test(line.text.trim());

/**
 * Lines as sung phrases: each phrase keeps the lyrics' own words (each with the singer's heard onset
 * when there are word timings, else a share of the line) and the lyrics line it came from.
 * `words`: the song's heard words (lyrics.words); a line's own are those inside it.
 */
export function phraseLines(lines: readonly (CaptureLine & { source?: number | null })[], words: readonly CaptureWord[] = []): CaptureLine[] {
  const input = lines
    .filter((line) => line.text.trim() && line.end > line.start)
    .map((line) => {
      const own = line.words?.length ? line.words : words.filter((word) => word.s >= line.start - 0.25 && word.s < line.end + 0.05);
      // The heard words only help when they are (nearly) this line's words: a transcription that
      // caught a few words of a long verse would squeeze the whole verse into those seconds.
      const count = line.text.trim().split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
      const usable = own.length >= count * 0.7 && own.length <= count * 1.4;
      return { start: line.start, end: line.end, text: line.text, source: line.source ?? null, words: usable ? own.map((word): [number, number] => [word.s, word.e]) : null };
    });
  return phrasesOf(input).map((phrase) => {
    // Punctuation on its own (" , ") joins the word before it.
    const timed: CaptureWord[] = [];
    for (const [index, w] of phrase.text.split(' ').entries()) {
      const s = phrase.words[index]?.[0] ?? phrase.start;
      const e = phrase.words[index]?.[1] ?? phrase.end;
      const last = timed.at(-1);
      if (last && !/[\p{L}\p{N}]/u.test(w)) {
        last.w += w;
        last.e = Math.max(last.e, e);
      } else timed.push({ w, s, e });
    }
    return { text: timed.map((word) => word.w).join(' '), start: phrase.start, end: phrase.end, source: phrase.source, words: timed };
  });
}

/**
 * Puts a corrected phrase into its lyrics line, keeping the rest of the line (and its spacing, which
 * holds the artist's line breaks). Null when the line no longer holds those words.
 */
export function replacePhrase(lineText: string, before: string, after: string): string | null {
  const norm = (token: string): string => token.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
  const pieces = lineText.split(/(\s+)/);
  const tokens = pieces.map((piece, index) => ({ piece, index })).filter((item) => item.index % 2 === 0 && item.piece);
  const want = before.split(/\s+/).map(norm).filter(Boolean);
  if (!want.length) return null;
  for (let at = 0; at + want.length <= tokens.length; at += 1) {
    if (!want.every((word, offset) => norm(tokens[at + offset]!.piece) === word)) continue;
    const first = tokens[at]!.index;
    const last = tokens[at + want.length - 1]!.index;
    return [...pieces.slice(0, first), after.trim(), ...pieces.slice(last + 1)].join('');
  }
  return null;
}

/**
 * The lines a singer sees: the lyric video's arranged rows where it has them (its line breaks, so
 * recording and the lyric video read the same), else each lyrics line as its sung phrases.
 */
export function singerLines(lines: readonly CaptureLine[], words: readonly CaptureWord[] = [], arranged: readonly CaptureLine[] | null = null): CaptureLine[] {
  const covered = new Set((arranged ?? []).map((row) => row.source));
  const rest = lines.map((line, index) => ({ ...line, source: line.source ?? index, words: line.words ?? null })).filter((line) => !covered.has(line.source));
  return [...(arranged ?? []), ...phraseLines(rest, words)].sort((a, b) => a.start - b.start);
}

/** The song cut into parts of consecutive sung lines (see singerLines). */
export function planParts(lines: readonly CaptureLine[], words: readonly CaptureWord[] = [], songSeconds = Infinity, arranged: readonly CaptureLine[] | null = null): CapturePart[] {
  const phrased = singerLines(lines, words, arranged);
  const sung = phrased.filter((line) => line.text.trim() && line.end > line.start).sort((a, b) => a.start - b.start);
  const groups: CaptureLine[][] = [];
  for (const line of sung) {
    const group = groups.at(-1);
    const first = group?.[0];
    const last = group?.at(-1);
    if (!group || !first || !last || line.start - last.end > GAP_BREAK || line.end - first.start > PART_MAX) groups.push([line]);
    else group.push(line);
  }
  return groups.map((group, index) => ({
    index,
    from: Math.max(0, group[0]!.start - LEAD_IN),
    to: Math.min(songSeconds, group.at(-1)!.end + TAIL),
    lines: group.map((line) => ({ text: line.text.trim(), start: line.start, end: line.end, source: line.source ?? null, ...(line.words?.length ? { words: line.words } : {}) })),
  }));
}

/** Words per second of a line: fast lines are the ones to coach. */
export const lineDensity = (line: CaptureLine): number => line.text.trim().split(/\s+/).filter(Boolean).length / Math.max(0.3, line.end - line.start);

/**
 * When the words are heard, one value per frame from `from` (1 = sung, 0 = not), `seconds` long at
 * `rate` frames a second. Word timings when there are any (gaps between words stay open under
 * 0.25 s: one phrase), else whole lines.
 */
export function expectedVoicing(part: { readonly lines: readonly CaptureLine[] }, from: number, seconds: number, rate: number): number[] {
  const frames = Math.max(0, Math.round(seconds * rate));
  const out = new Array<number>(frames).fill(0);
  const mark = (start: number, end: number): void => {
    const a = Math.max(0, Math.floor((start - from) * rate));
    const b = Math.min(frames, Math.ceil((end - from) * rate));
    for (let index = a; index < b; index += 1) out[index] = 1;
  };
  for (const line of part.lines) {
    if (line.words?.length) {
      for (const [index, word] of line.words.entries()) {
        const next = line.words[index + 1];
        mark(word.s, next && next.s - word.e < 0.25 ? next.s : word.e);
      }
    } else {
      mark(line.start, line.end);
    }
  }
  return out;
}

/** 1 where the voice is on (9 dB over the recording's own noise floor), 0 elsewhere; a flat recording is all 0. */
export function voicedFrames(levels: readonly number[]): number[] {
  const n = levels.length;
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.15)] ?? -90;
  const peak = sorted[Math.floor(n * 0.95)] ?? floor;
  // A flat recording (nothing sung, or a muted mic) never counts as voiced.
  const threshold = Math.max(floor + 9, peak - 30);
  return levels.map((level) => (peak - floor < 6 ? 0 : level >= threshold ? 1 : 0));
}

/** One line's own timing in a take. */
export interface LineTiming {
  /** Seconds this line was late (positive) or early (negative) against its words. */
  lag: number;
  /** Share of the line's words sung (voice on / lips moving) at that lag. */
  coverage: number;
}

/**
 * Each line's own timing: a whole take can be on time while one line rushes or drags. `active` is
 * 1 where the singer is singing (voice on, or lips moving), 0 where not, NaN where unknown (no face);
 * same frames as expectedVoicing from `from`. Each line is searched alone within ±maxLag, the
 * middle of its best plateau winning (the signals are smeared by a syllable or so).
 */
export function lineTimings(active: readonly number[], lines: readonly CaptureLine[], from: number, rate: number, maxLagSec = 0.6): LineTiming[] {
  const n = active.length;
  const seconds = n / rate;
  const all = expectedVoicing({ lines }, from, seconds, rate);
  const maxLag = Math.round(maxLagSec * rate);
  return lines.map((line) => {
    const own = expectedVoicing({ lines: [line] }, from, seconds, rate);
    const a = Math.max(0, Math.floor((line.start - from) * rate) - maxLag);
    const b = Math.min(n, Math.ceil((line.end - from) * rate) + maxLag);
    const scores: { lag: number; agreement: number; coverage: number }[] = [];
    for (let lag = -maxLag; lag <= maxLag; lag += 1) {
      let hit = 0;
      let sung = 0;
      let rest = 0;
      let quiet = 0;
      for (let index = a; index < b; index += 1) {
        const value = active[index + lag];
        if (value === undefined || Number.isNaN(value)) continue;
        if (own[index]) {
          sung += 1;
          hit += value;
        } else if (!all[index]) {
          quiet += 1;
          rest += 1 - value;
        }
      }
      const coverage = sung ? hit / sung : 0;
      scores.push({ lag, agreement: sung && quiet ? coverage * 0.7 + (rest / quiet) * 0.3 : coverage, coverage });
    }
    const top = Math.max(...scores.map((score) => score.agreement));
    const plateau = scores.filter((score) => score.agreement >= top - 0.01);
    const best = plateau[Math.floor(plateau.length / 2)] ?? { lag: 0, coverage: 0 };
    return { lag: Math.round((best.lag / rate) * 100) / 100, coverage: Math.round(best.coverage * 100) / 100 };
  });
}

export interface VoicingResult {
  /** Seconds the singer is late (positive) or early (negative) against the song. */
  lag: number;
  /** 0-1: how well sung / silent frames match at that lag (balanced: both halves count). */
  agreement: number;
  /** The mic is "on" through most of the gaps between lines: the song is coming through a speaker. */
  bleed: boolean;
  /** Share of the sung frames where the singer's voice is heard. */
  coverage: number;
}

/**
 * The singer's level (dB per frame, same rate as `expected`) against when the words are heard.
 * Voiced = 9 dB over the recording's own noise floor. The best lag within ±maxLag frames wins.
 */
export function voicingMatch(levels: readonly number[], expected: readonly number[], rate: number, maxLagSec = 0.8): VoicingResult {
  const n = Math.min(levels.length, expected.length);
  if (n === 0) return { lag: 0, agreement: 0, bleed: false, coverage: 0 };
  const voiced = voicedFrames(levels.slice(0, n));
  const maxLag = Math.round(maxLagSec * rate);
  let best = { lag: 0, agreement: -1, coverage: 0 };
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let hit = 0;
    let sung = 0;
    let quietHit = 0;
    let quiet = 0;
    for (let index = 0; index < n; index += 1) {
      const at = index + lag;
      if (at < 0 || at >= n) continue;
      if (expected[index]) {
        sung += 1;
        hit += voiced[at]!;
      } else {
        quiet += 1;
        quietHit += 1 - voiced[at]!;
      }
    }
    const coverage = sung ? hit / sung : 0;
    const agreement = sung && quiet ? (coverage + quietHit / quiet) / 2 : coverage;
    if (agreement > best.agreement) best = { lag, agreement, coverage };
  }
  // Bleed: the mic stays "on" through at least a second of gaps between the lines.
  const at = (index: number): number => voiced[index + best.lag] ?? 0;
  let gaps = 0;
  let gapVoiced = 0;
  for (let index = 0; index < n; index += 1) {
    if (!expected[index]) {
      gaps += 1;
      gapVoiced += at(index);
    }
  }
  const bleed = gaps >= rate && gapVoiced / gaps > 0.75;
  return { lag: best.lag / rate, agreement: Math.max(0, best.agreement), bleed, coverage: best.coverage };
}

const norm = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1);

/** Indexes of the captured lines a scene sings (most of each line's words heard in the scene's words). */
export function lineMatch(captured: readonly { text: string }[], sung: string): number[] {
  const heard = new Set(norm(sung));
  if (heard.size === 0) return [];
  return captured.flatMap((line, index) => {
    const words = norm(line.text);
    if (words.length === 0) return [];
    const shared = words.filter((word) => heard.has(word)).length;
    return shared / words.length >= 0.6 ? [index] : [];
  });
}

/* ------------------------------------------------------------------ the mouth */

/**
 * The singer's face, read in their browser while they sang (MediaPipe face blendshapes), about 20
 * samples a second. Every series has one value per sample; values are 0-1.
 */
export interface MouthTrack {
  /** Milliseconds into the recording. */
  t: number[];
  /** How far the jaw is open (jawOpen). */
  open: number[];
  /** Lips rounded / pushed forward (max of mouthFunnel, mouthPucker): "oo", "o", "w". */
  round: number[];
  /** Lips pressed together (max of mouthClose, mouthPress): "m", "b", "p". */
  closed: number[];
  /** Smiling into the line (mouthSmile). */
  smile: number[];
  /** Brows raised (browInnerUp): emotion on the line. */
  brow: number[];
  /** 1 when one face was found in the frame, 0 when not (turned away, out of frame, dark). */
  face: number[];
  /*
   * The head and the rest of the face (newer pages; older takes have none): what the neck does and
   * the feeling on the face, so the singing shots move like this singer, not only their mouth.
   */
  /** Head turned left / right, degrees (from the face's 3D pose). */
  yaw?: number[] | undefined;
  /** Head up / down, degrees (nods). */
  pitch?: number[] | undefined;
  /** Head leaning to a shoulder, degrees (tilt). */
  roll?: number[] | undefined;
  /** Eyes closed (eyeBlink, 0-1). */
  blink?: number[] | undefined;
  /** Brows knitted down (browDown, 0-1): intensity, hurt, anger. */
  frown?: number[] | undefined;
  /** Eyes narrowed (eyeSquint, 0-1): intensity, a real smile. */
  squint?: number[] | undefined;
}

/** Recording time (s) → song time of the part: the song started `offset` s into the recording. */
interface Timing {
  /** Song time the part starts at. */
  from: number;
  /** Seconds into the recording when the song started playing. */
  offset: number;
  /** The singer's measured lateness (s). */
  lag: number;
}

const percentile = (values: readonly number[], share: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * share)))]!;
};

/** One value per frame (at `rate`) of a mouth series, from recording time 0 (linear between samples; NaN where no face). */
export function resample(track: MouthTrack, series: readonly number[], rate: number, seconds: number): number[] {
  const frames = Math.max(0, Math.round(seconds * rate));
  const out = new Array<number>(frames).fill(Number.NaN);
  let at = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    const ms = (frame / rate) * 1000;
    while (at + 1 < track.t.length && track.t[at + 1]! <= ms) at += 1;
    const a = at;
    const b = Math.min(track.t.length - 1, at + 1);
    if (!track.face[a] && !track.face[b]) continue;
    const ta = track.t[a]!;
    const tb = track.t[b]!;
    if (ms < ta - 200 || ms > tb + 200) continue;
    const share = tb > ta ? Math.min(1, Math.max(0, (ms - ta) / (tb - ta))) : 0;
    const va = track.face[a] ? series[a]! : series[b]!;
    const vb = track.face[b] ? series[b]! : series[a]!;
    out[frame] = va + (vb - va) * share;
  }
  return out;
}

/**
 * How much the mouth is "singing" per frame (0-1): the jaw opening against this singer's own range,
 * or the jaw moving (syllables) within ~120 ms. NaN where no face was seen.
 */
export function mouthActivity(track: MouthTrack, rate: number, seconds: number): number[] {
  const open = resample(track, track.open, rate, seconds);
  const seen = open.filter((value) => !Number.isNaN(value));
  const low = percentile(seen, 0.1);
  const high = Math.max(low + 0.08, percentile(seen, 0.95));
  const span = Math.max(1, Math.round(0.12 * rate));
  return open.map((value, index) => {
    if (Number.isNaN(value)) return Number.NaN;
    let min = value;
    let max = value;
    for (let near = Math.max(0, index - span); near <= Math.min(open.length - 1, index + span); near += 1) {
      const other = open[near]!;
      if (Number.isNaN(other)) continue;
      min = Math.min(min, other);
      max = Math.max(max, other);
    }
    return Math.min(1, Math.max((value - low) / (high - low), ((max - min) / (high - low)) * 1.6));
  });
}

export interface MouthSync {
  /** Seconds the mouth is late (positive) or early (negative) against the words. */
  lag: number;
  /** 0-1: how well the mouth moves on the words and rests between them, at that lag. */
  agreement: number;
  /** Share of the sung frames where the mouth is visibly singing. */
  coverage: number;
  /** Share of the recording with a face in frame. */
  seen: number;
  /** How wide this singer opens on the loud parts (raw jawOpen, 90th percentile while singing). */
  articulation: number;
}

/** The mouth against when the words are heard (same frames as expectedVoicing). */
export function mouthMatch(track: MouthTrack, expected: readonly number[], rate: number, maxLagSec = 0.8): MouthSync {
  const n = expected.length;
  const seconds = n / rate;
  const activity = mouthActivity(track, rate, seconds);
  const seenFrames = activity.filter((value) => !Number.isNaN(value)).length;
  const seen = n ? seenFrames / n : 0;
  const open = resample(track, track.open, rate, seconds);
  if (seenFrames < rate) return { lag: 0, agreement: 0, coverage: 0, seen, articulation: 0 };
  const maxLag = Math.round(maxLagSec * rate);
  const scores: { lag: number; agreement: number; coverage: number }[] = [];
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let hit = 0;
    let sung = 0;
    let rest = 0;
    let quiet = 0;
    for (let index = 0; index < n; index += 1) {
      const value = activity[index + lag];
      if (value === undefined || Number.isNaN(value)) continue;
      const on = value >= 0.35 ? 1 : 0;
      if (expected[index]) {
        sung += 1;
        hit += on;
      } else {
        quiet += 1;
        rest += 1 - on;
      }
    }
    const coverage = sung ? hit / sung : 0;
    // Lips often stay parted between close lines: the rests weigh less than the words.
    const agreement = sung && quiet ? coverage * 0.7 + (rest / quiet) * 0.3 : coverage;
    scores.push({ lag, agreement, coverage });
  }
  // The activity is widened by the syllable window, so several lags score alike: the middle of that
  // plateau is the real lag (the first one would always read early).
  const top = Math.max(...scores.map((score) => score.agreement));
  const plateau = scores.filter((score) => score.agreement >= top - 0.01);
  const best = plateau[Math.floor(plateau.length / 2)] ?? { lag: 0, agreement: 0, coverage: 0 };
  const singing = open.filter((value, index) => !Number.isNaN(value) && expected[index - best.lag]);
  return { lag: best.lag / rate, agreement: Math.max(0, best.agreement), coverage: best.coverage, seen, articulation: Math.round(percentile(singing, 0.9) * 100) / 100 };
}

/** What the mouth did on one word. */
export interface WordMouth {
  w: string;
  /** Peak jaw opening (0-1, raw). */
  open: number;
  /** Most rounded (0-1). */
  round: number;
  /** Most pressed (0-1). */
  closed: number;
  smile: number;
}

/** What the mouth did on one sung line, measured. */
export interface LineMouth {
  /** Peak jaw opening on the line (0-1, raw jawOpen). */
  open: number;
  /** Against this singer's own widest (0-1). */
  relative: number;
  /** Recording time (s) with the most open, clearest mouth: where the still is taken. */
  peakAt: number | null;
  /** Share of the line with the face in frame. */
  seen: number;
  /** The words barely moved the lips. */
  mumbled: boolean;
  words: WordMouth[];
  /** The measured shapes in words, for a video model ("jaw drops wide on “love”, lips round on “you”"). */
  note: string;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** The track's samples between two recording times (s), face seen. */
function during(track: MouthTrack, from: number, to: number): number[] {
  const out: number[] = [];
  for (let index = 0; index < track.t.length; index += 1) {
    const at = track.t[index]! / 1000;
    if (at >= from && at <= to && track.face[index]) out.push(index);
  }
  return out;
}

const wordsOf = (line: CaptureLine): CaptureWord[] => {
  if (line.words?.length) return line.words;
  const words = line.text.split(/\s+/).filter(Boolean);
  const step = (line.end - line.start) / Math.max(1, words.length);
  return words.map((w, index) => ({ w, s: line.start + step * index, e: line.start + step * (index + 1) }));
};

/** Per line (same order as the part's lines): what the mouth did, measured, and where its best still is. */
export function lineMouths(track: MouthTrack, lines: readonly CaptureLine[], timing: Timing, lags?: readonly (number | null | undefined)[]): LineMouth[] {
  const all = track.open.filter((_, index) => track.face[index]);
  const widest = Math.max(0.15, percentile(all, 0.97));
  return lines.map((line, lineIndex) => {
    // Each line read where it was really sung (its own timing when known), else at the take's lag.
    const lag = lags?.[lineIndex] ?? timing.lag;
    const toRec = (song: number): number => song - timing.from + timing.offset + lag;
    const samples = during(track, toRec(line.start) - 0.08, toRec(line.end) + 0.12);
    const expectedSamples = Math.max(1, ((line.end - line.start + 0.2) * track.t.length) / Math.max(1, (track.t.at(-1) ?? 1) / 1000));
    const seen = Math.min(1, samples.length / expectedSamples);
    let open = 0;
    let peakAt: number | null = null;
    for (const index of samples) {
      const value = track.open[index]!;
      if (value > open) {
        open = value;
        peakAt = track.t[index]! / 1000;
      }
    }
    const words = wordsOf(line).map((word) => {
      const near = during(track, toRec(word.s) - 0.06, toRec(Math.max(word.e, word.s + 0.12)) + 0.06);
      const max = (series: number[]): number => round2(near.reduce((best, index) => Math.max(best, series[index]!), 0));
      return { w: word.w, open: max(track.open), round: max(track.round), closed: max(track.closed), smile: max(track.smile) };
    });
    const relative = round2(Math.min(1, open / widest));
    // Mumbled: the jaw hardly moves on a line of several words (a held or hummed line is not mumbled).
    const many = words.length >= 3 && line.end - line.start < words.length * 0.9;
    // Measured against how wide this singer opens (a naturally small mouth is not "mumbling").
    const mumbled = seen >= 0.5 && many && open < Math.min(0.12, Math.max(0.06, widest * 0.4));
    return { open: round2(open), relative, peakAt, seen: round2(seen), mumbled, words, note: mouthNote(words, open, widest) };
  });
}

const clean = (word: string): string => word.replace(/[^\p{L}\p{N}']/gu, '');

/** The line's most telling mouth shapes, in words (up to three), for the video model. */
export function mouthNote(words: readonly WordMouth[], peak: number, widest: number): string {
  if (!words.length) return '';
  const parts: string[] = [];
  const wide = [...words].sort((a, b) => b.open - a.open)[0];
  if (wide && wide.open >= Math.max(0.25, widest * 0.6) && clean(wide.w)) parts.push(`jaw drops wide on “${clean(wide.w)}”`);
  const roundWord = [...words].filter((word) => word !== wide).sort((a, b) => b.round - a.round)[0];
  if (roundWord && roundWord.round >= 0.35 && clean(roundWord.w)) parts.push(`lips round forward on “${clean(roundWord.w)}”`);
  const shut = words.find((word) => word.closed >= 0.35 && /^[mbp]/i.test(clean(word.w)));
  if (shut) parts.push(`lips press shut on “${clean(shut.w)}”`);
  const smiling = words.find((word) => word.smile >= 0.45);
  if (smiling && parts.length < 3) parts.push(`smiles into “${clean(smiling.w)}”`);
  if (!parts.length) parts.push(peak / widest < 0.4 ? 'small, relaxed mouth (sung softly)' : 'clear, even mouth shapes');
  return parts.slice(0, 3).join(', ');
}

/** What the head and face did on a line, measured (needs the head series: newer pages). */
export interface LineFace {
  /** Degrees the head moved up and down (nodding), and side to side (turning). */
  nod: number;
  turn: number;
  /** Its lean to a shoulder, degrees (absolute). */
  tilt: number;
  /** Share of the line sung with the eyes closed. */
  eyesClosed: number;
  /** Brows lifted (pleading, longing), knitted (intensity), smiling (0-1, a strong moment on the line). */
  brow: number;
  frown: number;
  smile: number;
  /** The feeling the face shows, in a word or two. */
  emotion: string;
  /** For the video model: "aching: head nods with the beat, eyes close, brows lift". */
  note: string;
}

/** How the singer moves over the whole take. */
export interface MotionProfile {
  nodsPerMin: number;
  /** Typical head movement while singing (degrees, up-down and side to side together). */
  headRange: number;
  /** Their usual lean (degrees, absolute). */
  tilt: number;
  /** Share of the singing with the eyes closed. */
  eyesClosed: number;
  /** The feelings the face showed, most first (share of lines). */
  emotions: { label: string; share: number }[];
  note: string;
}

const hasHead = (track: MouthTrack): boolean => Boolean(track.pitch?.length === track.t.length && track.yaw?.length === track.t.length);
const range = (values: number[]): number => (values.length < 3 ? 0 : percentile(values, 0.9) - percentile(values, 0.1));
const pick = (series: number[] | undefined, indexes: readonly number[]): number[] => (series ? indexes.map((index) => series[index]!).filter((value) => Number.isFinite(value)) : []);

/** The feeling on a face from its strongest moments on a line. */
export function emotionOf(face: { smile: number; brow: number; frown: number; squint: number; eyesClosed: number }): string {
  if (face.smile >= 0.35) return face.brow >= 0.3 ? 'joyful' : 'warm';
  if (face.frown >= 0.35 && face.squint >= 0.3) return 'fierce';
  if (face.frown >= 0.3) return 'intense';
  if (face.brow >= 0.35 && face.eyesClosed >= 0.3) return 'aching';
  if (face.brow >= 0.35) return 'pleading';
  if (face.eyesClosed >= 0.4) return 'lost in the song';
  return 'calm';
}

/** Per line (same order as the part's lines): the head, eyes and brows, measured; null without the head series. */
export function lineFaces(track: MouthTrack, lines: readonly CaptureLine[], timing: Timing, lags?: readonly (number | null | undefined)[]): LineFace[] | null {
  if (!hasHead(track)) return null;
  return lines.map((line, lineIndex) => {
    const lag = lags?.[lineIndex] ?? timing.lag;
    const toRec = (song: number): number => song - timing.from + timing.offset + lag;
    const samples = during(track, toRec(line.start) - 0.1, toRec(line.end) + 0.2);
    const strong = (series: number[] | undefined): number => round2(percentile(pick(series, samples), 0.8));
    const blink = pick(track.blink, samples);
    const face = {
      nod: Math.round(range(pick(track.pitch, samples))),
      turn: Math.round(range(pick(track.yaw, samples))),
      tilt: Math.round(Math.abs(percentile(pick(track.roll, samples), 0.5))),
      eyesClosed: round2(blink.length ? blink.filter((value) => value >= 0.5).length / blink.length : 0),
      brow: strong(track.brow),
      frown: strong(track.frown),
      smile: strong(track.smile),
    };
    const emotion = emotionOf({ ...face, squint: strong(track.squint) });
    const parts: string[] = [];
    if (face.nod >= 8) parts.push(face.nod >= 18 ? 'head nods hard with the beat' : 'head nods with the beat');
    if (face.turn >= 12) parts.push('turns the head side to side');
    if (face.tilt >= 7) parts.push('head tilted to one side');
    if (face.eyesClosed >= 0.3) parts.push(face.eyesClosed >= 0.6 ? 'eyes closed through the line' : 'eyes close on the long notes');
    if (face.brow >= 0.35) parts.push('brows lift');
    if (face.frown >= 0.3) parts.push('brows knit');
    if (!parts.length) parts.push(face.nod < 3 && face.turn < 4 ? 'head held still' : 'small, natural head movement');
    return { ...face, emotion, note: `${emotion}: ${parts.slice(0, 3).join(', ')}` };
  });
}

/** The whole take's movement: nods a minute, how much the head moves, the usual lean, eyes, feelings. */
export function motionProfile(track: MouthTrack, faces: readonly LineFace[] | null): MotionProfile | null {
  if (!hasHead(track) || !faces?.length) return null;
  const seen = track.t.map((_, index) => index).filter((index) => track.face[index]);
  const pitch = pick(track.pitch, seen);
  // Nods: up-down swings of 4 degrees or more (each nod is a down and an up).
  let swings = 0;
  let turn = pitch[0] ?? 0;
  let direction = 0;
  for (const value of pitch) {
    if (direction === 0) {
      if (Math.abs(value - turn) >= 4) {
        direction = value > turn ? 1 : -1;
        turn = value;
        swings += 1;
      }
    } else if (direction > 0 ? value > turn : value < turn) {
      turn = value;
    } else if (Math.abs(value - turn) >= 4) {
      direction = -direction;
      turn = value;
      swings += 1;
    }
  }
  const seconds = seen.length ? (track.t[seen.at(-1)!]! - track.t[seen[0]!]!) / 1000 : 0;
  const nodsPerMin = seconds > 5 ? Math.round((swings / 2 / seconds) * 60) : 0;
  const middle = (values: number[]): number => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : 0);
  const headRange = Math.round(middle(faces.map((face) => Math.hypot(face.nod, face.turn))));
  const tilt = Math.round(middle(faces.map((face) => face.tilt)));
  const eyesClosed = round2(faces.reduce((sum, face) => sum + face.eyesClosed, 0) / faces.length);
  const counts = new Map<string, number>();
  for (const face of faces) counts.set(face.emotion, (counts.get(face.emotion) ?? 0) + 1);
  const emotions = [...counts.entries()].map(([label, count]) => ({ label, share: round2(count / faces.length) })).sort((a, b) => b.share - a.share);
  const parts: string[] = [];
  parts.push(nodsPerMin >= 25 ? `nods with the beat a lot (about ${nodsPerMin} a minute)` : nodsPerMin >= 8 ? `nods with the beat (about ${nodsPerMin} a minute)` : 'keeps the head fairly still');
  if (headRange >= 15) parts.push('big, free head movement');
  if (tilt >= 7) parts.push('a habitual head tilt');
  if (eyesClosed >= 0.25) parts.push(`eyes closed on about ${Math.round(eyesClosed * 100)}% of the lines`);
  const feel = emotions.slice(0, 2).map((item) => item.label).join(', then ');
  return { nodsPerMin, headRange, tilt, eyesClosed, emotions, note: `Mostly ${feel}; ${parts.join(', ')}.` };
}

/** What the character keeps from an approved capture: a still and a note per sung line. */
export interface CharacterCapture {
  captureId: string;
  at: string;
  lines: {
    text: string;
    still: string;
    note: string;
    /** Measured from the singer's face: how wide (0-1 of their own widest) and the shapes in words. */
    mouth?: { open: number; relative: number; note: string } | undefined;
    /** Measured head, eyes and brows on the line, and its feeling. */
    face?: { emotion: string; note: string } | undefined;
  }[];
  /** How they move over the whole capture: nods, head range, lean, eyes, feelings (newer captures). */
  motion?: MotionProfile | undefined;
  /** How wide this singer opens when they sing (raw jawOpen, 0-1), measured over the whole capture. */
  articulation?: number | undefined;
  /** The singer's lips lead (positive ms) or trail their voice: real singers shape words just before the sound. */
  leadMs?: number | undefined;
}

/** Captured lines a lip-synced scene sings: their stills (first), what the face does on them, and how wide the mouth opens. */
export function captureFor(capture: CharacterCapture | null | undefined, matches: number[]): { stills: string[]; notes: string[]; articulation?: number } {
  if (!capture) return { stills: [], notes: [] };
  const lines = matches.map((index) => capture.lines[index]).filter((line): line is CharacterCapture['lines'][number] => Boolean(line));
  const measured = lines.flatMap((line) => (line.mouth ? [line.mouth.relative] : []));
  // On these lines, against how wide they sing anywhere: 0-1 (soft lines low, belted lines high).
  const articulation = measured.length ? measured.reduce((sum, value) => sum + value, 0) / measured.length : undefined;
  return {
    stills: lines.map((line) => line.still),
    notes: lines
      .filter((line) => line.note.trim() || line.mouth?.note || line.face?.note)
      .map(
        (line) =>
          `On “${line.text.slice(0, 80)}”: ${[line.note.trim(), line.mouth?.note ? `measured mouth: ${line.mouth.note}` : '', line.face?.note ? `head and face: ${line.face.note}` : ''].filter(Boolean).join('; ')}`,
      ),
    ...(articulation !== undefined ? { articulation: Math.round(articulation * 100) / 100 } : {}),
  };
}
