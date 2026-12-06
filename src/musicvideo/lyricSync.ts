/**
 * The lyric video and the project's lyrics stay one arrangement, both ways.
 *
 *   cards → lyrics   (lyricsFromCards) the lyric video's arranged cards ARE the lyrics: each card row
 *                    is a line (its words, its line breaks, its timing), moved from the mix back onto
 *                    the original song's time. Saved with every plan save, so a correction made on
 *                    the video reaches every scene, the film's subtitles, the Lyrics editor and the
 *                    singers' capture links. Lines the cards don't speak for stay as they are (outside
 *                    the video, not in the mix, or left out by the director as not sung); a line whose
 *                    card the artist deleted goes.
 *   lyrics → cards   (cardsFollow) a fix made in the Lyrics editor reaches the cards: the row that
 *                    shows the line takes the new words and timing, a removed line's row goes, a new
 *                    line gets its own card.
 *
 * Row `source` (the line's index in the project's lyrics) is rewritten by the server on every sync,
 * so the stored plan's sources always point at the current lyrics.
 */
import type { Lyrics } from './audio.js';
import { mixPieces, mixPositions, type AudioEdits } from './audio.js';
import { sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';

type Line = Lyrics['lines'][number];
type HeardWord = NonNullable<Lyrics['words']>[number];
export interface SyncRow {
  text: string;
  source: number | null;
  sourceText: string | null;
  words: [number, number][];
  strong?: number[] | undefined;
}
export interface SyncCard {
  id: string;
  start: number;
  end: number;
  rows: SyncRow[];
  hidden?: boolean | undefined;
  [extra: string]: unknown;
}

const r2 = (value: number): number => +value.toFixed(2);
const r3 = (value: number): number => +value.toFixed(3);
const tokensOf = (text: string): string[] => text.trim().split(/\s+/).filter(Boolean);
const spread = (count: number, from: number, to: number): [number, number][] => {
  const step = Math.max(0.2, to - from) / Math.max(1, count);
  return Array.from({ length: count }, (_, index): [number, number] => [r3(from + index * step), r3(from + (index + 1) * step - Math.min(0.04, step * 0.2))]);
};

/** Mix time ↔ original song time (the DAW's cuts, swaps and copied events). */
export interface SongMapping {
  toSong: (mix: number) => number | null;
  positions: (song: number) => number[];
}

/** The project's lyrics and how its mix maps onto the original song (as songContext places the lines). */
export async function songMapping(projectId: string): Promise<{ lyrics: Lyrics | null; map: SongMapping }> {
  const [row] = await sql<{ lyrics: Lyrics | null; audioEdits: AudioEdits | null; originalSongId: string | null; musicAssetId: string | null }[]>`
    SELECT m.lyrics, m.audio_edits, m.original_song_id, p.music_asset_id FROM mv_projects m JOIN studio_projects p ON p.id = m.project_id WHERE m.project_id = ${projectId}`;
  const identity: SongMapping = { toSong: (mix) => mix, positions: (song) => [song] };
  if (!row) return { lyrics: null, map: identity };
  const ids = [row.originalSongId, row.musicAssetId].filter((id): id is string => Boolean(id));
  const assets = ids.length ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ANY(${ids}::uuid[])` : [];
  const original = assets.find((asset) => asset.id === row.originalSongId);
  const mix = assets.find((asset) => asset.id === row.musicAssetId);
  const seconds = mix && original && mix.id !== original.id ? original.meta.durationSec : undefined;
  if (!seconds || (!row.audioEdits?.regions?.length && !row.audioEdits?.clips?.length)) return { lyrics: row.lyrics, map: identity };
  const pieces = mixPieces(seconds, row.audioEdits);
  return {
    lyrics: row.lyrics,
    map: {
      toSong: (at) => {
        const piece = pieces.find((item) => at >= item.at - 0.001 && at < item.at + (item.to - item.from));
        return piece ? piece.from + (at - piece.at) : null;
      },
      positions: (song) => mixPositions(pieces, song),
    },
  };
}

/** A row's word times for its text: the stored ones when they match, else spread over its span (as the editor shows them). */
function rowTimes(row: SyncRow, card: SyncCard): [number, number][] {
  const count = tokensOf(row.text).length;
  if (row.words.length === count) return row.words;
  return spread(count, row.words[0]?.[0] ?? card.start, row.words.at(-1)?.[1] ?? card.end);
}

const sameLines = (a: readonly Line[], b: readonly Line[]): boolean =>
  a.length === b.length && a.every((line, index) => line.text === b[index]!.text && Math.abs(line.start - b[index]!.start) < 0.005 && Math.abs(line.end - b[index]!.end) < 0.005);

/**
 * The project's lyrics as the cards arrange them, and the cards with their sources pointing at those
 * lines. `previous`: the cards stored before this save (their sources point at the current lyrics):
 * a line one of them showed that no card shows now was deleted on the video. Null when the cards
 * hold no words or there are no lyrics yet.
 */
export function lyricsFromCards(lyrics: Lyrics | null, cards: readonly SyncCard[], previous: readonly SyncCard[] | null, map: SongMapping): { lyrics: Lyrics; cards: SyncCard[]; changed: boolean } | null {
  if (!lyrics) return null;
  interface Made {
    line: Line;
    words: HeardWord[];
    edited: boolean;
  }
  const made: Made[] = [];
  /** Each row's line, and how far its mix place is from the song (to put a copy's words back in its own place). */
  const rowLine = new Map<string, { item: Made; shift: number; times: [number, number][] }>();
  for (const card of [...cards].sort((a, b) => a.start - b.start)) {
    for (const [index, row] of card.rows.entries()) {
      const tokens = tokensOf(row.text);
      if (!tokens.length) continue;
      const times = rowTimes(row, card);
      const anchor = map.toSong(times[0]![0]) ?? map.toSong(card.start);
      if (anchor === null) continue;
      const shift = anchor - times[0]![0];
      const words = tokens.map((w, at) => ({ w, s: r3(times[at]![0] + shift), e: r3(Math.max(times[at]![0] + 0.06, times[at]![1]) + shift) }));
      const line: Line = { start: r2(words[0]!.s), end: r2(Math.max(words[0]!.s + 0.2, words.at(-1)!.e)), text: tokens.join(' ') };
      if (line.start < 0) continue;
      const edited = row.sourceText === null || row.text.trim() !== row.sourceText.trim();
      // A repeated chorus is one line of the song: its copies in the mix land on the same place (an edited copy wins).
      const same = made.find((item) => Math.abs(item.line.start - line.start) < 0.25);
      if (same) {
        if (edited && !same.edited) Object.assign(same, { line, words, edited });
        rowLine.set(`${card.id}:${index}`, { item: same, shift, times });
        continue;
      }
      const item = { line, words, edited };
      made.push(item);
      rowLine.set(`${card.id}:${index}`, { item, shift, times });
    }
  }
  if (!made.length) return null;

  const overlaps = (a: Line, b: Line): boolean => Math.abs(a.start - b.start) < 0.3 || (a.start < b.end - 0.05 && b.start < a.end - 0.05);
  const shownBefore = new Set((previous ?? []).flatMap((card) => card.rows.map((row) => row.source)).filter((source): source is number => source !== null));
  const kept = lyrics.lines.filter((line, index) => !made.some((item) => overlaps(item.line, line)) && !shownBefore.has(index));
  const lines = [...kept, ...made.map((item) => item.line)].sort((a, b) => a.start - b.start);

  // The heard words (timing anchors) follow: inside a card's line they are the card's words.
  const heard = lyrics.words ?? null;
  const words = heard?.length
    ? [...heard.filter((word) => !made.some((item) => word.s >= item.line.start - 0.05 && word.s < item.line.end + 0.05)), ...made.flatMap((item) => item.words)].sort((a, b) => a.s - b.s)
    : heard;

  const synced = cards.map((card) => ({
    ...card,
    rows: card.rows.map((row, index) => {
      const found = rowLine.get(`${card.id}:${index}`);
      if (!found) return row;
      const { item, shift, times } = found;
      const source = lines.indexOf(item.line);
      const mine = tokensOf(row.text).join(' ') === item.line.text;
      // The other copy of an edited chorus takes the correction too, sung in its own place in the mix.
      const words = mine ? times : item.words.map((word): [number, number] => [r3(word.s - shift), r3(word.e - shift)]);
      const next: SyncRow = { ...row, text: item.line.text, source, sourceText: item.line.text, words };
      if (!mine || words.length !== row.words.length) delete next.strong;
      return next;
    }),
  }));
  const changed = !sameLines(lines, lyrics.lines) || JSON.stringify(words ?? null) !== JSON.stringify(lyrics.words ?? null);
  const engine = lyrics.engine.includes('lyric video') ? lyrics.engine : `${lyrics.engine} + lyric video`;
  return { lyrics: { ...lyrics, lines, text: lines.map((line) => line.text).join('\n'), words, engine }, cards: synced, changed };
}

/**
 * Cards after the project's lyrics were edited elsewhere (`before` → `after`): each line is matched
 * by place (closest start), its rows take the new words and move with its timing; a removed line's
 * rows go; a new line in the video gets a card of its own. Null when nothing changed.
 */
export function cardsFollow(cards: readonly SyncCard[], before: readonly Line[], after: readonly Line[], map: SongMapping, span: { start: number; end: number }): SyncCard[] | null {
  const match = new Map<number, number>();
  const taken = new Set<number>();
  const pairs = before
    .flatMap((line, from) => after.map((next, to) => ({ from, to, gap: Math.abs(next.start - line.start) + (next.text === line.text ? 0 : 0.05) })))
    .filter((pair) => pair.gap < 0.8)
    .sort((a, b) => a.gap - b.gap);
  for (const pair of pairs) {
    if (match.has(pair.from) || taken.has(pair.to)) continue;
    match.set(pair.from, pair.to);
    taken.add(pair.to);
  }

  let changed = false;
  const next: SyncCard[] = [];
  for (const card of cards) {
    let shift: number | null = null;
    const rows: SyncRow[] = [];
    for (const row of card.rows) {
      const old = row.source === null ? undefined : before[row.source];
      if (row.source === null || !old) {
        rows.push(row);
        continue;
      }
      const to = match.get(row.source);
      if (to === undefined) {
        changed = true;
        continue;
      }
      const line = after[to]!;
      const delta = line.start - old.start;
      shift ??= delta;
      // A row that is the whole line takes the new words; a part of a line (split on the video) keeps its own.
      const whole = row.text.trim() === old.text.trim();
      const text = whole ? line.text : row.text;
      const count = tokensOf(text).length;
      const moved = row.words.map(([start, end]): [number, number] => [r3(start + delta), r3(end + delta)]);
      const words = whole && count !== row.words.length && moved.length ? spread(count, moved[0]![0], Math.max(moved.at(-1)![1], moved[0]![0] + (line.end - line.start))) : moved;
      const updated: SyncRow = { ...row, text, source: to, sourceText: whole ? line.text : row.sourceText, words };
      if (words !== moved) delete updated.strong;
      if (JSON.stringify(updated) !== JSON.stringify(row)) changed = true;
      rows.push(updated);
    }
    if (!rows.length) continue;
    next.push(shift ? { ...card, start: r3(Math.max(0, card.start + shift)), end: r3(Math.max(card.start + shift + 0.4, card.end + shift)), rows } : { ...card, rows });
  }

  // New lines (no line before them at that place): a card each, where the mix plays them inside the video.
  after.forEach((line, index) => {
    if (taken.has(index) || !line.text.trim()) return;
    for (const at of map.positions(line.start)) {
      if (at < span.start - 0.5 || at > span.end + 0.5) continue;
      const length = Math.max(0.6, line.end - line.start);
      next.push({
        id: `ly${Date.now().toString(36)}${index.toString(36)}${Math.round(at * 10).toString(36)}`.slice(0, 40),
        start: r3(Math.max(0, at - 0.15)),
        end: r3(at + length + 0.3),
        rows: [{ text: line.text, source: index, sourceText: line.text, words: spread(tokensOf(line.text).length, at, at + length) }],
      });
      changed = true;
    }
  });
  return changed ? next.sort((a, b) => a.start - b.start).slice(0, 500) : null;
}
