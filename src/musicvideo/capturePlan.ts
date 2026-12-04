/**
 * Performance capture, the pure parts (no database, no ffmpeg, no AI):
 *
 *   planParts()        the song cut into takes a singer can do in one go: consecutive sung lines,
 *                      up to ~30 s, broken at long instrumental gaps, each with a short count-in
 *   expectedVoicing()  when, in a part, the words are heard (from the word timings, else the lines)
 *   voicingMatch()     the singer's mic level against that: how well they sang in time, how late or
 *                      early, and whether the song is leaking into the mic (no headphones)
 *   lineMatch()        which captured lines a scene sings (by their words, so later cuts to the
 *                      mix do not break it)
 */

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

/** The song cut into parts of consecutive sung lines. */
export function planParts(lines: readonly CaptureLine[], words: readonly CaptureWord[] = [], songSeconds = Infinity): CapturePart[] {
  const sung = lines.filter((line) => line.text.trim() && line.end > line.start).sort((a, b) => a.start - b.start);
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
    lines: group.map((line) => {
      const own = words.filter((word) => word.s >= line.start - 0.25 && word.s < line.end + 0.05);
      return { text: line.text.trim(), start: line.start, end: line.end, ...(own.length ? { words: own } : {}) };
    }),
  }));
}

/** Words per second of a line: fast lines are the ones to coach. */
export const lineDensity = (line: CaptureLine): number => line.text.trim().split(/\s+/).filter(Boolean).length / Math.max(0.3, line.end - line.start);

/**
 * When the words are heard, one value per frame from `from` (1 = sung, 0 = not), `seconds` long at
 * `rate` frames a second. Word timings when there are any (gaps between words stay open under
 * 0.25 s: one phrase), else whole lines.
 */
export function expectedVoicing(part: Pick<CapturePart, 'lines'>, from: number, seconds: number, rate: number): number[] {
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
  const sorted = [...levels.slice(0, n)].sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.15)] ?? -90;
  const peak = sorted[Math.floor(n * 0.95)] ?? floor;
  // A flat recording (nothing sung, or a muted mic) never counts as voiced.
  const threshold = Math.max(floor + 9, peak - 30);
  const voiced = levels.slice(0, n).map((level) => (peak - floor < 6 ? 0 : level >= threshold ? 1 : 0));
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

/** What the character keeps from an approved capture: a still and a note per sung line. */
export interface CharacterCapture {
  captureId: string;
  at: string;
  lines: { text: string; still: string; note: string }[];
}

/** Captured lines a lip-synced scene sings: their stills (first) and what the face does on them. */
export function captureFor(capture: CharacterCapture | null | undefined, matches: number[]): { stills: string[]; notes: string[] } {
  if (!capture) return { stills: [], notes: [] };
  const lines = matches.map((index) => capture.lines[index]).filter((line): line is CharacterCapture['lines'][number] => Boolean(line));
  return { stills: lines.map((line) => line.still), notes: lines.filter((line) => line.note.trim()).map((line) => `On “${line.text.slice(0, 80)}”: ${line.note}`) };
}
