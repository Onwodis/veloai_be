/**
 * Sung phrases: the lyric video's units. A lyric "line" is often a whole paragraph (pasted lyrics,
 * a transcription that ran lines together); on screen that is words mumbled into one card, out of
 * time. A phrase is what the singer sings in one breath:
 *
 *   with heard words   each word has the singer's own onset (the transcription's word timings); a new
 *                      phrase starts after a breath (a gap of BREATH seconds or more), after a
 *                      comma / full stop once the phrase has some words, or when it gets too long
 *                      to read (MAX_WORDS / MAX_CHARS, cut at the widest gap inside it)
 *   without            the line's time is shared by word length (an estimate: "time the words to the
 *                      singer" fixes it) and the line is cut at punctuation, else into balanced
 *                      pieces of about 6 words
 *
 * The lyric video's cards hold one or two phrases; the director groups them (songReading.ts).
 */

export interface Phrase {
  start: number;
  end: number;
  text: string;
  /** The lyric line (index in the video's lines) it comes from. */
  line: number;
  /** That line's index in the project's lyrics (null = not mapped). */
  source: number | null;
  /** Each word's [start, end] on the mix. */
  words: [number, number][];
  /** True when the timings are the singer's own (heard), false when estimated. */
  heard: boolean;
}

/** A gap this long between two sung words is a breath. */
export const BREATH = 0.32;
const MAX_WORDS = 9;
const MAX_CHARS = 46;
const MIN_WORDS_BEFORE_PUNCTUATION = 3;

interface Timed {
  text: string;
  start: number;
  end: number;
  /** The lyrics broke the line before this word (a new line, or 2+ spaces where one was flattened). */
  newLine?: boolean;
}

/** The words, each marked when the text broke the line before it. */
function tokenize(text: string): { text: string; newLine: boolean }[] {
  const parts = text.trim().split(/(\s+)/);
  const tokens: { text: string; newLine: boolean }[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const word = parts[index];
    if (!word) continue;
    const gap = parts[index - 1] ?? '';
    tokens.push({ text: word, newLine: index > 0 && (gap.length >= 2 || gap.includes('\n')) });
  }
  return tokens;
}

/** The line's words with times: the heard onsets in order, or a share of the line by word length. */
function timed(line: { start: number; end: number; text: string; words: [number, number][] | null }): { words: Timed[]; heard: boolean } {
  const tokens = tokenize(line.text);
  const heard = [...(line.words ?? [])].filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start - 0.01).sort((a, b) => a[0] - b[0]);
  if (heard.length && tokens.length) {
    const words: Timed[] = tokens.map((token, index) => {
      const at = tokens.length === heard.length ? index : Math.min(heard.length - 1, Math.round((index * (heard.length - 1)) / Math.max(1, tokens.length - 1)));
      return { text: token.text, start: heard[at]![0], end: heard[at]![1], newLine: token.newLine };
    });
    for (const [index, word] of words.entries()) {
      const next = words[index + 1];
      if (next && next.start <= word.start) next.start = word.start + 0.05;
      word.end = next ? Math.max(word.start + 0.06, Math.min(Math.max(word.end, word.start + 0.06), next.start)) : Math.max(word.start + 0.12, word.end);
    }
    return { words, heard: true };
  }
  const weights = tokens.map((token) => Math.max(2, token.text.replace(/[^\p{L}\p{N}]/gu, '').length));
  const total = weights.reduce((sum, value) => sum + value, 0) || 1;
  const span = Math.max(0.2, line.end - line.start) * 0.94;
  let at = line.start;
  return {
    words: tokens.map((token, index) => {
      const length = (weights[index]! / total) * span;
      const word: Timed = { text: token.text, start: at, end: at + length, newLine: token.newLine };
      at += length;
      return word;
    }),
    heard: false,
  };
}

const ends = (text: string): boolean => /[,.;:!?…]$/.test(text);
const chars = (words: Timed[]): number => words.reduce((sum, word) => sum + word.text.length, 0) + Math.max(0, words.length - 1);

/** Cuts a too-long phrase at its widest gap (heard) or in the middle (estimated), until every piece reads. */
function fit(words: Timed[], heard: boolean): Timed[][] {
  if (words.length <= MAX_WORDS && chars(words) <= MAX_CHARS) return [words];
  let cut = Math.floor(words.length / 2);
  if (heard) {
    let widest = -1;
    for (let index = 2; index <= words.length - 2; index += 1) {
      const gap = words[index]!.start - words[index - 1]!.end;
      // Prefer the widest gap near the middle (a gap at the edge would leave a one-word stub).
      const weight = gap - Math.abs(index - words.length / 2) * 0.02;
      if (weight > widest) {
        widest = weight;
        cut = index;
      }
    }
  } else {
    // Estimated timing: cut after punctuation near the middle when there is one.
    const marks = words.map((word, index) => (ends(word.text) ? index + 1 : -1)).filter((index) => index >= 2 && index <= words.length - 2);
    if (marks.length) cut = marks.reduce((best, index) => (Math.abs(index - words.length / 2) < Math.abs(best - words.length / 2) ? index : best));
  }
  return [...fit(words.slice(0, cut), heard), ...fit(words.slice(cut), heard)];
}

export function phrasesOf(lines: readonly { start: number; end: number; text: string; source?: number | null; words: [number, number][] | null }[]): Phrase[] {
  const phrases: Phrase[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.text.trim()) continue;
    const { words, heard } = timed(line);
    // Breaths and punctuation first: what the singer sings in one go.
    const groups: Timed[][] = [];
    for (const word of words) {
      const group = groups.at(-1);
      const last = group?.at(-1);
      const breath = Boolean(last && heard && word.start - last.end >= BREATH);
      const pause = Boolean(last && group!.length >= MIN_WORDS_BEFORE_PUNCTUATION && ends(last.text));
      // The artist broke the line here: their phrasing wins.
      const written = Boolean(last && word.newLine);
      if (!group || breath || pause || written) groups.push([word]);
      else group.push(word);
    }
    for (const group of groups.flatMap((items) => fit(items, heard))) {
      if (!group.length) continue;
      phrases.push({
        start: +group[0]!.start.toFixed(3),
        end: +group.at(-1)!.end.toFixed(3),
        text: group.map((word) => word.text).join(' '),
        line: index,
        source: line.source ?? null,
        words: group.map((word) => [+word.start.toFixed(3), +word.end.toFixed(3)]),
        heard,
      });
    }
  }
  return phrases.sort((a, b) => a.start - b.start);
}
