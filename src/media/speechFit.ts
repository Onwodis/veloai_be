/**
 * Speech fit: will a spoken line fit the shot it is written on?
 *
 * Every generated shot has a hard length (the video models film a few seconds at a time). A line
 * that takes longer to say than its shot forces something to give: the voice is rushed or runs
 * over the next shot, the lip-synced face is stretched over too few frames, and talking models
 * improvise to cover the gap (words that are not in the script). So a line is held to its shot
 * everywhere a script is WRITTEN (the director's drafts) and SUBMITTED (the creator's edits):
 *
 *   speechSeconds()   how long a line takes to say: words at a natural pace, the pauses at
 *                     sentence and clause breaks, characters for scripts written without spaces
 *   splitSpeech()     a line cut into pieces that each fit: at sentence ends first, then at
 *                     clause marks, then between words; pieces balanced, never a word cut
 *   splitLongLines()  a scene list with every over-long line spread over consecutive scenes
 *                     (the caller says how a piece of a scene is built)
 *
 * Commercials, YouTube films and the music video's cold open all use it, with the same pace, so a
 * line the editor accepts is a line the shoot can say. fe/src/utils/speechFit.ts mirrors the
 * estimate and the splitting for the editors' live meters: change both together.
 */

/** A natural spoken pace (ads, narration, dialogue). The writers are asked for less (WRITE_PACE). */
export const WORDS_PER_SECOND = 2.5;
/** The pace the writers are asked to write at, so the drafts land with a little air. */
export const WRITE_PACE = 2.2;
/** Scripts without spaces (Chinese, Japanese, Korean, Thai): characters per second. */
const CHARS_PER_SECOND = 4.5;
const SENTENCE_PAUSE = 0.35;
const CLAUSE_PAUSE = 0.15;
/** Air after the last word before the cut. */
export const SPEECH_TAIL = 0.3;

const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/gu;
const HAS_SOUND = /[\p{L}\p{N}]/u;

/** Seconds it takes to say `text` at a natural pace (0 for no words). */
export function speechSeconds(text: string): number {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 0;
  const glyphs = clean.match(NO_SPACE_SCRIPT)?.length ?? 0;
  let words = 0;
  for (const token of clean.replace(NO_SPACE_SCRIPT, ' ').split(' ')) {
    if (!HAS_SOUND.test(token)) continue;
    // "2024", "15,000": said as several words.
    words += /\d{3,}/.test(token) ? 2 : 1;
  }
  const body = clean.replace(/[.!?…]+["')\]]*\s*$/u, '');
  const sentences = body.match(/[.!?…]+(?=\s)/gu)?.length ?? 0;
  const clauses = body.match(/[,;:—–]|\s-\s/gu)?.length ?? 0;
  return words / WORDS_PER_SECOND + glyphs / CHARS_PER_SECOND + sentences * SENTENCE_PAUSE + clauses * CLAUSE_PAUSE;
}

/** The shortest shot that holds the line: the speech, the lead-in before it and the air after it. */
export function speechNeed(text: string, lead = 0): number {
  const seconds = speechSeconds(text);
  return seconds ? seconds + lead + SPEECH_TAIL : 0;
}

/** About how many words fit in a shot, for the writers' prompts (written at WRITE_PACE). */
export function wordBudget(seconds: number, lead = 0): number {
  return Math.max(0, Math.floor((seconds - lead - SPEECH_TAIL) * WRITE_PACE));
}

/** "5 s → 10 words, 8 s → 16 words": the budget table the writers are given. */
export function budgetTable(seconds: number[], lead = 0): string {
  return seconds.map((value) => `${value} s → at most ${wordBudget(value, lead)} words`).join(', ');
}

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);

/** Cuts text after each mark the pattern matches (the mark stays with the piece before it). */
function cutAfter(text: string, marks: RegExp): string[] {
  return text
    .split(marks)
    .map((piece) => piece.trim())
    .filter(Boolean);
}

/** The smallest pieces a line may be cut into, each at most `max` seconds where words allow. */
function units(text: string, max: number): string[] {
  const out: string[] = [];
  for (const sentence of cutAfter(text, /(?<=[.!?…]["')\]]*)\s+/u)) {
    if (speechSeconds(sentence) <= max) {
      out.push(sentence);
      continue;
    }
    for (const clause of cutAfter(sentence, /(?<=[,;:—–])\s+|\s+(?=[—–-]\s)/u)) {
      if (speechSeconds(clause) <= max) {
        out.push(clause);
        continue;
      }
      // Between words, in even groups (a single clause too long to say in one shot).
      const list = words(clause);
      const groups = Math.ceil(speechSeconds(clause) / max);
      const size = Math.ceil(list.length / groups);
      for (let at = 0; at < list.length; at += size) out.push(list.slice(at, at + size).join(' '));
    }
  }
  return out;
}

/**
 * The line in as few pieces as fit `maxSeconds` of speech each, kept in order and as even as the
 * breaks allow (a 12 s line becomes two 6 s pieces, not 10 s + 2 s). One piece when it fits.
 */
export function splitSpeech(text: string, maxSeconds: number): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || speechSeconds(clean) <= maxSeconds) return clean ? [clean] : [];
  const parts = units(clean, maxSeconds);
  const cost = parts.map((part) => speechSeconds(part));
  const span = (from: number, to: number): number => cost.slice(from, to).reduce((sum, value) => sum + value, 0) + Math.max(0, to - from - 1) * SENTENCE_PAUSE;
  // Fewest groups whose longest piece fits, by linear partition (lines have a few dozen units at most).
  for (let groups = Math.max(2, Math.ceil(span(0, parts.length) / maxSeconds)); groups <= parts.length; groups += 1) {
    const best: number[][] = Array.from({ length: groups + 1 }, () => new Array<number>(parts.length + 1).fill(Infinity));
    const cut: number[][] = Array.from({ length: groups + 1 }, () => new Array<number>(parts.length + 1).fill(0));
    best[0]![0] = 0;
    for (let group = 1; group <= groups; group += 1) {
      for (let end = group; end <= parts.length; end += 1) {
        for (let start = group - 1; start < end; start += 1) {
          const worst = Math.max(best[group - 1]![start]!, span(start, end));
          if (worst < best[group]![end]!) {
            best[group]![end] = worst;
            cut[group]![end] = start;
          }
        }
      }
    }
    if (best[groups]![parts.length]! > maxSeconds + 1e-6) continue;
    const pieces: string[] = [];
    let end = parts.length;
    for (let group = groups; group >= 1; group -= 1) {
      const start = cut[group]![end]!;
      pieces.unshift(parts.slice(start, end).join(' '));
      end = start;
    }
    return pieces;
  }
  return parts;
}

export interface LineSplit {
  /** The scene's place in the list it came from (0-based). */
  index: number;
  /** How many scenes it became. */
  into: number;
}

/**
 * Spreads every line that does not fit its longest possible shot over consecutive scenes.
 * `maxSpeech(item)` is the speech one shot of that item can hold (its longest length, minus the
 * lead-in and the air); `piece(item, line, index, count)` builds piece `index` of `count`.
 */
export function splitLongLines<T>(
  items: readonly T[],
  options: { line: (item: T) => string; maxSpeech: (item: T) => number; piece: (item: T, line: string, index: number, count: number) => T },
): { items: T[]; splits: LineSplit[] } {
  const out: T[] = [];
  const splits: LineSplit[] = [];
  items.forEach((item, index) => {
    const line = options.line(item).trim();
    const pieces = line ? splitSpeech(line, options.maxSpeech(item)) : [];
    if (pieces.length <= 1) {
      out.push(item);
      return;
    }
    splits.push({ index, into: pieces.length });
    pieces.forEach((text, at) => out.push(options.piece(item, text, at, pieces.length)));
  });
  return { items: out, splits };
}

/** The start of a line, for messages: “We bake every loaf by hand…”. */
export function quoteStart(text: string, count = 6): string {
  const list = words(text);
  return `“${list.slice(0, count).join(' ')}${list.length > count ? '…' : ''}”`;
}

/** Rounds up to the next half second. */
export const halfUp = (seconds: number): number => Math.ceil(seconds * 2 - 1e-9) / 2;

/** The words of `text` cut to what `seconds` of speech holds: at a sentence end when one is near, else between words. */
export function trimSpeech(text: string, seconds: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (speechSeconds(clean) <= seconds) return clean;
  const sentences = cutAfter(clean, /(?<=[.!?…]["')\]]*)\s+/u);
  let kept = '';
  for (const sentence of sentences) {
    const next = kept ? `${kept} ${sentence}` : sentence;
    if (speechSeconds(next) > seconds) break;
    kept = next;
  }
  if (kept && speechSeconds(kept) >= seconds * 0.6) return kept;
  const list = words(clean);
  let count = list.length;
  while (count > 1 && speechSeconds(list.slice(0, count).join(' ')) > seconds) count -= 1;
  return `${list.slice(0, count).join(' ').replace(/[,;:—–-]+$/u, '')}…`;
}
