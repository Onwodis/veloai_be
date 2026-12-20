/**
 * Lyrics video: an optional stage (skip it any time) that turns the song into an animated lyric
 * video. Its scenes are 3D animated backgrounds (React Three Fiber templates, fe/…/lyricvideo) with
 * the lyrics flowing in sync, every scene its own background, palette, lyric style and transition.
 *
 *   lyrics    ONE source of truth: mv_projects.lyrics. The video shows them on the mix timeline
 *             (songContext); each line carries its source index, so an edit made in the lyric video
 *             is saved to the project's lyrics (and from there reaches every scene, see
 *             refreshSceneLyrics), and an edit made anywhere else shows up here.
 *   plan      the scenes and the look (mv_projects.lyric_video, mig 061), saved as the artist edits
 *   render    in the artist's browser, frame by frame (WebCodecs H.264, nothing dropped), with the
 *             song mixed in there too (WebCodecs AAC, the same slice of the mix): the finished MP4
 *             is the artist's to download the moment the last frame is drawn. A copy is then
 *             uploaded as a video asset and kept as the project's lyric video; the server only
 *             writes the export details into it (stream copy, nothing re-encoded). A render made
 *             without the song (a browser with no audio encoder, or the song would not load) gets
 *             the song laid under it here instead (ffmpeg, AAC).
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AuthContext } from '../middleware/authenticate.js';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import { deleteObject, downloadToFile, keys, readUrl, uploadFile } from '../services/storage.service.js';
import { sceneStarts } from '../studio/assemble.js';
import { thumbnail } from '../studio/files.js';
import { json, sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { getStudioSettings } from '../studio/settings.js';
import type { Lyrics } from './audio.js';
import { analyseRhythm, RHYTHM_VERSION, type Rhythm } from './rhythm.js';
import { access, charged, load, touch } from './service.js';
import { phrasesOf, type Phrase } from './phrases.js';
import { readSong, type SongReading } from './songReading.js';
import { linesIn, songContext } from './songmap.js';
import { exportTitle } from '../utils/exportTitle.js';
import { cardsFollow, lyricsFromCards, songMapping, type SyncCard } from './lyricSync.js';
import type { LyricVideoLook } from './lyricStyles.js';

const id = z.string().trim().min(1).max(40);
export const lyricVideoPlanSchema = z.strictObject({
  version: z.literal(1),
  scenes: z
    .array(
      z.strictObject({
        id,
        start: z.number().min(0).max(3600),
        end: z.number().min(0).max(3600),
        /** 3D background template. */
        background: id,
        palette: id,
        /** How the lyrics animate in this scene. */
        style: id,
        /** How this scene arrives (and the one before leaves). */
        transition: id,
        /** How strongly the picture reacts to the music (0 = still, 2 = wild). */
        intensity: z.number().min(0).max(2),
      }),
    )
    .min(1)
    .max(120),
  /** One background all the way through (null = each scene's own). */
  oneBackground: id.nullable(),
  font: id,
  textSize: z.number().min(0.5).max(2),
  /** The gap between words, times the default (0.3 em at least); optional: older plans use 1. */
  wordSpacing: z.number().min(0.6).max(2.5).optional(),
  position: z.enum(['center', 'lower', 'upper']),
  uppercase: z.boolean(),
  glow: z.number().min(0).max(2),
  /** Seconds a scene change takes. */
  transitionSeconds: z.number().min(0.2).max(3),
  /** Show the next card, dimmed, near the end of a long instrumental break. */
  showUpcoming: z.boolean(),
  seed: z.number().int().min(0).max(2_147_483_647),
  /*
   * Lyric cards: the video's own arrangement of the words, at most two lines on screen at a time,
   * one card after another, changing on the beat (the cards are built from the project's lyrics on
   * the device, so a lyric fixed anywhere shows here). Optional: older plans use the defaults.
   */
  /** Lines per card (1 or 2). */
  linesPerCard: z.union([z.literal(1), z.literal(2)]).optional(),
  /** What a card change locks to: the beat, the bar, or the words exactly. */
  cardSnap: z.enum(['beat', 'bar', 'off']).optional(),
  /** Beats a card shows before its first word. */
  cardLead: z.number().min(0).max(4).optional(),
  /** Beats it stays after its last word (short breaths are always bridged). */
  cardHold: z.number().min(0).max(8).optional(),
  /** Darkens the 3D picture (0 = none, 0.8 = very dark) so the words always read. */
  dim: z.number().min(0).max(0.8).optional(),
  /** Per-card timing moves, in beats (card key → in / out). */
  cardShifts: z
    .record(z.string().max(40), z.strictObject({ in: z.number().min(-16).max(16), out: z.number().min(-16).max(16) }))
    .refine((value) => Object.keys(value).length <= 600, 'Too many card adjustments.')
    .optional(),
  /** Widescreen bars (2.2:1) on landscape videos (default on). */
  bars: z.boolean().optional(),
  /** The part of the song to export (mix seconds); null = the whole video. */
  range: z.strictObject({ start: z.number().min(0).max(3600), end: z.number().min(0).max(3600) }).nullable().optional(),
  /**
   * The arranged lyric cards: the timeline's lyric track, set when the director arranged the song
   * (which lines share a card, which stand alone, when each comes and goes) or the artist edited a
   * card. null / missing = built from the lyrics automatically.
   */
  cards: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(40),
        start: z.number().min(0).max(3600),
        end: z.number().min(0).max(3600),
        rows: z
          .array(
            z.strictObject({
              text: z.string().max(200),
              /** The project lyric line it shows (fixes made to that line follow); null = written here. */
              source: z.number().int().min(0).max(5000).nullable(),
              /** That line's text when the row was made: a later fix replaces the row unless it was edited here. */
              sourceText: z.string().max(400).nullable(),
              /** Each word's [start, end] on the mix (the singer's own timing when it was heard). */
              words: z.array(z.tuple([z.number().min(0).max(3600), z.number().min(0).max(3600)])).max(80),
              /** Words (by position) the director marked as carrying the line: lit in the accent colour. */
              strong: z.array(z.number().int().min(0).max(80)).max(8).optional(),
            }),
          )
          .min(1)
          .max(2),
        /** Kept on the timeline but never shown in the video. */
        hidden: z.boolean().optional(),
        /** Seconds after the card comes in before its second row does (default 0.5). */
        rowDelay: z.number().min(0.5).max(60).optional(),
        /** How long it takes to come in / to go (unset = the style's own entrance and exit). */
        fadeIn: z.number().min(0).max(30).optional(),
        fadeOut: z.number().min(0).max(30).optional(),
        /** Locked on the timeline (can't be moved, trimmed, cut or deleted until unlocked). */
        locked: z.boolean().optional(),
        /** The timeline row it was dropped on (display only; unset = the first row free at its time). */
        lane: z.number().int().min(0).max(3).optional(),
      }),
    )
    .max(500)
    .nullable()
    .optional(),
});
export type LyricVideoPlan = z.infer<typeof lyricVideoPlanSchema>;

/** What the export dialog collected: embedded in the MP4 and used for its file name. */
export interface ExportDetails {
  title?: string | undefined;
  artist?: string | undefined;
  album?: string | undefined;
  genre?: string | undefined;
  releaseAt?: string | undefined;
  copyright?: string | undefined;
  isrc?: string | undefined;
  description?: string | undefined;
  fileName?: string | undefined;
}
interface Output {
  key: string;
  thumbKey: string;
  durationSec: number;
  sizeBytes: number;
  width: number;
  height: number;
  renderedAt: string;
  details?: ExportDetails;
}

/** A safe download name ("Artist - Title (Lyric Video).mp4"). */
const downloadName = (name: string): string => `${name.replace(/[^\w .()&,'-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'lyric video'}.mp4`;

/** ffmpeg -metadata pairs for the standard MP4 tags (QuickTime / iTunes / players / YouTube read these). */
function metadataArgs(details: ExportDetails | undefined): string[] {
  if (!details) return [];
  const clean = (value: string | undefined): string => (value ?? '').replace(/[\r\n]+/g, ' ').trim();
  const comment = [clean(details.description), details.isrc ? `ISRC ${clean(details.isrc)}` : ''].filter(Boolean).join(' · ');
  const pairs: [string, string][] = [
    ['title', clean(details.title)],
    ['artist', clean(details.artist)],
    ['album_artist', clean(details.artist)],
    ['album', clean(details.album)],
    ['genre', clean(details.genre)],
    ['date', clean(details.releaseAt)],
    ['copyright', clean(details.copyright)],
    ['description', clean(details.description)],
    ['comment', comment],
  ];
  return pairs.filter(([, value]) => value).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
}
interface Stored {
  status: 'NONE' | 'DRAFT' | 'RENDERED' | 'SKIPPED';
  plan: LyricVideoPlan | null;
  output: Output | null;
  skippedAt?: string | null;
  updatedAt?: string;
  /** Drum hits + frequency bands of the mix it was measured on (rhythm.ts). */
  rhythm?: { assetId: string; data: Rhythm } | null;
  /** The director's reading of the song (songReading.ts). */
  reading?: SongReading | null;
  /** When Auto Director prepared it (godMode.ts: words timed, song read): the stage arranges it once and offers a one-click export. */
  preparedAt?: string | null;
}

const empty: Stored = { status: 'NONE', plan: null, output: null };
const parseStored = (value: unknown): Stored => ({ ...empty, ...((value as Partial<Stored> | null) ?? {}) });

async function stored(projectId: string): Promise<Stored> {
  const [row] = await sql<{ lyricVideo: unknown }[]>`SELECT lyric_video FROM mv_projects WHERE project_id = ${projectId}`;
  return parseStored(row?.lyricVideo);
}
/** Writes the stage's own fields (merged: the rhythm and the reading are written separately). */
async function saveStored(projectId: string, value: Stored): Promise<void> {
  const { rhythm: _rhythm, reading: _reading, ...own } = value;
  await sql`UPDATE mv_projects SET lyric_video = COALESCE(lyric_video, '{}'::jsonb) || ${json({ ...own, updatedAt: new Date().toISOString() })}, updated_at = now() WHERE project_id = ${projectId}`;
}
async function saveField(projectId: string, field: 'rhythm' | 'reading' | 'preparedAt', value: unknown): Promise<void> {
  await sql`UPDATE mv_projects SET lyric_video = COALESCE(lyric_video, '{}'::jsonb) || ${json({ [field]: value })} WHERE project_id = ${projectId}`;
}

/** Auto Director prepared the lyrics video now (godMode.ts). */
export async function markLyricVideoPrepared(projectId: string): Promise<void> {
  await saveField(projectId, 'preparedAt', new Date().toISOString());
}

/** A fingerprint of the lyrics a reading was made from. */
/**
 * Each line's heard words (the speech model's own timings, from the transcription), moved onto the
 * mix with their line: what the cards light word by word, and where the singer breathes.
 */
export function heardWordsOf(lyrics: Pick<Lyrics, 'lines' | 'words'> | null | undefined): (line: { start: number; source?: number }) => [number, number][] | null {
  const heard = lyrics?.words ?? null;
  const original = lyrics?.lines ?? [];
  return (line) => {
    const from = line.source === undefined ? undefined : original[line.source];
    if (!heard?.length || !from) return null;
    const inside = heard.filter((word) => word.s >= from.start - 0.25 && word.s < from.end + 0.05);
    return inside.length ? inside.map((word) => [+(line.start + word.s - from.start).toFixed(3), +(line.start + word.e - from.start).toFixed(3)]) : null;
  };
}

/**
 * The lyric video's arranged rows (its cards' lines, as the director or the artist set them on the
 * timeline), moved from the mix back onto the ORIGINAL song's time (what a singer records against):
 * the line breaks a singer sees while recording match the lyric video's. Rows without a lyrics line
 * (written on the card) or whose line is not in the mix are left out; null when nothing is arranged.
 */
export async function arrangedLyricRows(projectId: string): Promise<{ text: string; start: number; end: number; source: number; words: { w: string; s: number; e: number }[] }[] | null> {
  const state = await stored(projectId).catch(() => null);
  const cards = (state?.plan?.cards ?? []).filter((card) => !card.hidden);
  if (!cards.length) return null;
  const [context, [row]] = await Promise.all([songContext(projectId, { analyse: false }), sql<{ lyrics: Lyrics | null }[]>`SELECT lyrics FROM mv_projects WHERE project_id = ${projectId}`]);
  const original = row?.lyrics?.lines ?? [];
  const seen = new Set<string>();
  const rows: { text: string; start: number; end: number; source: number; words: { w: string; s: number; e: number }[] }[] = [];
  for (const card of cards) {
    for (const item of card.rows) {
      const source = item.source;
      const from = source === null ? undefined : original[source];
      if (source === null || !from || !item.words.length || !item.text.trim()) continue;
      // Where this line sits in the mix (a repeated chorus can sit in several places): the one this row is in.
      const first = item.words[0]![0];
      const places = context.lines.filter((line) => (line as { source?: number }).source === source && line.start <= first + 0.3);
      const place = places.reduce<(typeof places)[number] | null>((best, line) => (!best || line.start > best.start ? line : best), null);
      if (!place) continue;
      const shift = place.start - from.start;
      const tokens = item.text.trim().split(/\s+/);
      const timed = tokens.map((w, index) => {
        const at = tokens.length === item.words.length ? index : Math.min(item.words.length - 1, Math.round((index * (item.words.length - 1)) / Math.max(1, tokens.length - 1)));
        return { w, s: +(item.words[at]![0] - shift).toFixed(3), e: +(item.words[at]![1] - shift).toFixed(3) };
      });
      const start = timed[0]!.s;
      const key = `${source}:${start.toFixed(1)}`;
      if (start < 0 || seen.has(key)) continue;
      seen.add(key);
      rows.push({ text: tokens.join(' '), start, end: Math.max(start + 0.2, timed.at(-1)!.e), source, words: timed });
    }
  }
  return rows.length ? rows.sort((a, b) => a.start - b.start) : null;
}

/** A lyric on the music video, on the mix timeline: one line, or a lyrics-video card's rows (\n). */
export interface VideoLyric {
  start: number;
  end: number;
  text: string;
  /** Each word's [start, end] on the mix in reading order (null: not timed to the singer). */
  words: [number, number][] | null;
}

/**
 * The lyrics the music video shows (storyboard preview and master alike), on the mix timeline.
 * When the lyrics video was arranged, its cards ARE the lyrics: the same words, the same line
 * breaks (at most two rows a card), the same timing; otherwise the project's lyrics line by line,
 * each word on the singer's own timing when the words were timed to the singer.
 */
export async function videoLyrics(projectId: string): Promise<{ lines: VideoLyric[]; songStart: number; fromLyricVideo: boolean }> {
  const [context, state, [row]] = await Promise.all([
    songContext(projectId, { analyse: false }),
    stored(projectId).catch(() => null),
    sql<{ lyrics: Lyrics | null }[]>`SELECT lyrics FROM mv_projects WHERE project_id = ${projectId}`,
  ]);
  const cards = (state?.plan?.cards ?? []).filter((card) => !card.hidden && card.rows.some((item) => item.text.trim()));
  if (cards.length) {
    const lines = cards.map((card) => {
      const rows = card.rows.filter((item) => item.text.trim());
      const words: [number, number][] = [];
      let timed = true;
      for (const item of rows) {
        const tokens = item.text.trim().split(/\s+/);
        if (!item.words.length) {
          timed = false;
          continue;
        }
        tokens.forEach((_, index) => {
          const at = tokens.length === item.words.length ? index : Math.min(item.words.length - 1, Math.round((index * (item.words.length - 1)) / Math.max(1, tokens.length - 1)));
          words.push([item.words[at]![0], item.words[at]![1]]);
        });
      }
      return { start: card.start, end: Math.max(card.start + 0.3, card.end), text: rows.map((item) => item.text.trim()).join('\n'), words: timed && words.length ? words : null };
    });
    return { lines: lines.sort((a, b) => a.start - b.start), songStart: context.songStart, fromLyricVideo: true };
  }
  const lines = videoLinesOf(context, row?.lyrics)
    .filter((line) => line.text.trim())
    .map((line) => ({ start: line.start, end: line.end, text: line.text.trim(), words: line.words && line.words.length === line.text.trim().split(/\s+/).length ? line.words : null }));
  return { lines, songStart: context.songStart, fromLyricVideo: false };
}

/** The lyrics video's look (font, capitals, glow, palette, style), read without its cards. */
export async function lyricVideoLook(projectId: string): Promise<LyricVideoLook | null> {
  const [row] = await sql<{ font: string | null; uppercase: boolean | null; glow: number | null; position: string | null; textSize: number | null; palette: string | null; style: string | null }[]>`
    SELECT lyric_video->'plan'->>'font' AS font, (lyric_video->'plan'->>'uppercase')::boolean AS uppercase, (lyric_video->'plan'->>'glow')::float8 AS glow,
      lyric_video->'plan'->>'position' AS position, (lyric_video->'plan'->>'textSize')::float8 AS text_size,
      lyric_video->'plan'->'scenes'->0->>'palette' AS palette, lyric_video->'plan'->'scenes'->0->>'style' AS style
    FROM mv_projects WHERE project_id = ${projectId} AND lyric_video->'plan' IS NOT NULL AND jsonb_typeof(lyric_video->'plan') = 'object'`;
  return row ?? null;
}

/** The video's lyric lines on the mix, each with its project line (source) and its heard words. */
function videoLinesOf(context: { lines: { start: number; end: number; text: string }[] }, lyrics: Pick<Lyrics, 'lines' | 'words'> | null | undefined) {
  const wordsOf = heardWordsOf(lyrics);
  return context.lines.map((line) => {
    const source = (line as { source?: number }).source;
    return { start: +line.start.toFixed(3), end: +line.end.toFixed(3), text: line.text, source: source ?? null, words: wordsOf({ start: line.start, ...(source === undefined ? {} : { source }) }) };
  });
}

const lyricsKeyOf = (lines: { start: number; text: string }[]): string => {
  let hash = 0;
  for (const line of lines) for (const char of `${line.start.toFixed(1)}|${line.text}\n`) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return `${lines.length}:${(hash >>> 0).toString(36)}`;
};

/**
 * A saved reading moved onto new word timings, when only the timings changed (the words timed to the
 * singer, a line nudged): the same words in the same phrases on the same lines, so every index in
 * it still holds and the song needn't be read (and paid for) again. Null when the words changed.
 */
function retimed(reading: SongReading, now: Phrase[]): Phrase[] | null {
  const old = reading.phrases;
  if (!old?.length) return null;
  const norm = (token: string): string => token.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const flat = now.flatMap((phrase) => phrase.text.split(' ').map((token, index) => ({ token: norm(token), at: phrase.words[index], line: phrase.line, heard: phrase.heard })));
  const before = old.flatMap((phrase) => phrase.text.split(' ').map((token) => ({ token: norm(token), line: phrase.line })));
  if (flat.length !== before.length) return null;
  for (const [index, word] of before.entries()) {
    const match = flat[index]!;
    if (match.token !== word.token || match.line !== word.line || !match.at) return null;
  }
  let at = 0;
  return old.map((phrase) => {
    const words = flat.slice(at, at + phrase.text.split(' ').length);
    at += words.length;
    const times = words.map((word) => word.at!);
    return { ...phrase, start: times[0]![0], end: times.at(-1)![1], words: times, heard: words.every((word) => word.heard) };
  });
}

/** The mix's rhythm detail: cached per mix, measured the first time it is needed (never throws). */
/** A mix whose rhythm couldn't be measured isn't downloaded and measured again on every view for a while. */
const rhythmFailed = new Map<string, number>();
const RETRY_AFTER_MS = 15 * 60 * 1000;
/** One measurement per mix at a time (views opened together share it). */
const measuring = new Map<string, Promise<Rhythm>>();

async function rhythmFor(projectId: string, state: Stored, mix: AssetRow | undefined): Promise<Rhythm | null> {
  if (!mix) return null;
  if (state.rhythm?.assetId === mix.id && state.rhythm.data.version === RHYTHM_VERSION) return state.rhythm.data;
  if (Date.now() - (rhythmFailed.get(mix.id) ?? 0) < RETRY_AFTER_MS) return null;
  try {
    let running = measuring.get(mix.id);
    if (!running) {
      running = (async () => {
        const data = await analyseRhythm(mix.key);
        await saveField(projectId, 'rhythm', { assetId: mix.id, data });
        return data;
      })().finally(() => measuring.delete(mix.id));
      measuring.set(mix.id, running);
    }
    return await running;
  } catch (error) {
    logger.warn({ err: error, projectId }, 'rhythm not measured');
    rhythmFailed.set(mix.id, Date.now());
    return null;
  }
}

/**
 * The working mix's rhythm detail (kick / snare / hat hits, band curves) for any stage: the camera
 * planner and the auto transitions use the kicks. Cached with the lyric video per mix; null when the
 * song can't be measured (never throws).
 */
export async function projectRhythm(projectId: string): Promise<Rhythm | null> {
  const [row] = await sql<{ lyricVideo: unknown; musicAssetId: string | null }[]>`
    SELECT m.lyric_video, p.music_asset_id FROM mv_projects m JOIN studio_projects p ON p.id = m.project_id WHERE m.project_id = ${projectId}`;
  if (!row?.musicAssetId) return null;
  const [mix] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${row.musicAssetId} AND status = 'READY'`;
  return rhythmFor(projectId, parseStored(row.lyricVideo), mix).catch(() => null);
}

/** The stage's status for the director's view (the rail chip). */
export function lyricVideoStatus(value: unknown): { status: Stored['status']; renderedAt: string | null; updatedAt: string | null } {
  const state = parseStored(value);
  return { status: state.status, renderedAt: state.output?.renderedAt ?? null, updatedAt: state.updatedAt ?? null };
}

/** Everything the lyric video editor and player need. */
export async function lyricVideoView(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, false);
  // Cards from before the lyrics followed them: synced first, so the lines below are the cards' own.
  await syncStoredCards(projectId);
  const { project, mv } = await load(workspaceId, projectId);
  const [context, state] = await Promise.all([songContext(projectId), stored(projectId)]);
  const [mix] = project.musicAssetId ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${project.musicAssetId} AND status = 'READY'` : [];
  const analysis = context.analysis;
  const rhythm = await rhythmFor(projectId, state, mix);
  const { costs } = await getStudioSettings();
  const videoLines = videoLinesOf(context, mv.lyrics);
  // The saved reading, kept current for free when only the timings moved (read once, reused).
  const key = lyricsKeyOf(context.lines);
  let reading = state.reading;
  if (reading && reading.lyricsKey !== key) {
    const phrases = retimed(reading, phrasesOf(videoLines));
    if (phrases) {
      reading = { ...reading, phrases, lyricsKey: key };
      await saveField(projectId, 'reading', reading);
    }
  }
  // The amplitude envelope, 2000 points (each the loudest sample of its slice): kicks and swells for the visuals.
  const envelope = analysis?.peaks?.length
    ? (() => {
        const buckets = 2000;
        const size = analysis.peaks.length / buckets;
        return Array.from({ length: buckets }, (_, index) => {
          let peak = 0;
          for (let at = Math.floor(index * size); at < Math.floor((index + 1) * size); at += 1) {
            const pair = analysis.peaks[at];
            if (pair) peak = Math.max(peak, Math.abs(pair[0]), Math.abs(pair[1]));
          }
          return +peak.toFixed(3);
        });
      })()
    : [];
  return {
    status: state.status,
    plan: state.plan,
    output: state.output
      ? {
          url: await readUrl(state.output.key),
          downloadUrl: await readUrl(state.output.key, downloadName(state.output.details?.fileName || `${exportTitle(project.title)} (lyric video)`)),
          thumbUrl: await readUrl(state.output.thumbKey),
          durationSec: state.output.durationSec,
          sizeBytes: state.output.sizeBytes,
          width: state.output.width,
          height: state.output.height,
          renderedAt: state.output.renderedAt,
          details: state.output.details ?? null,
        }
      : null,
    aspect: project.aspect,
    title: project.title,
    // assetId: the browser export mixes this file in itself, read through the API (GET …/audio/source?assetId) when the device has no copy.
    song: mix ? { url: await readUrl(mix.key), assetId: mix.id, durationSec: context.songSeconds ?? mix.meta.durationSec ?? null, start: context.songStart } : null,
    /** On the mix timeline; `source` = the line's index in the project's lyrics (edits go there); `words` = heard word timings. */
    lines: videoLines,
    /** What the singer sings in one breath (phrases.ts): the units the cards are made of. */
    phrases: phrasesOf(videoLines),
    /** The words carry the singer's own timing (else they are estimated: "time the words to the singer"). */
    wordsTimed: videoLines.some((line) => (line.words?.length ?? 0) > 0),
    /** Drum hits and bass / mid / high curves of the mix (null while it can't be measured). */
    rhythm: rhythm ? { fps: rhythm.fps, low: rhythm.low, mid: rhythm.mid, high: rhythm.high, hits: rhythm.hits } : null,
    /** The director's reading (emotions, key moments); stale once the lyrics changed. */
    reading: reading ? { ...reading, stale: reading.lyricsKey !== key } : null,
    readingCost: costs.mvChat,
    /** When Auto Director prepared it (words timed, song read); null when it never did. */
    preparedAt: state.preparedAt ?? null,
    analysis: analysis
      ? {
          bpm: analysis.bpm,
          beats: analysis.beats,
          downbeats: analysis.downbeats,
          energy: analysis.energy,
          sections: analysis.sections,
          key: analysis.key ? { mode: analysis.key.mode, label: analysis.key.label } : null,
          envelope,
          duration: analysis.duration,
          // The measured feel (songFeel.ts): emotion per 0.5 s, danceability, builds / drops / breakdowns / peaks.
          feel: analysis.feel
            ? {
                mood: analysis.feel.mood,
                danceability: analysis.feel.danceability,
                arousal: analysis.feel.arousal,
                valence: analysis.feel.valence,
                sections: analysis.feel.sections,
                moments: analysis.feel.moments,
              }
            : null,
        }
      : null,
  };
}

/** The reading, with anything unexpected turned into a message the artist can act on (the hold is released). */
async function readSafely(map: Parameters<typeof readSong>[0]): ReturnType<typeof readSong> {
  try {
    return await readSong(map);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error({ err: error }, 'song reading failed');
    throw new AppError(502, 'INTERNAL_ERROR', `Reading the song failed (${(error instanceof Error ? error.message : String(error)).slice(0, 160)}). Nothing was charged; try again.`);
  }
}

/**
 * The director reads the song for the lyric video (emotions, key moments, words to emphasise).
 * Charged like a director reply; the result is kept until the artist asks again.
 */
export async function readLyricVideoSong(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  const [context, state] = await Promise.all([songContext(projectId), stored(projectId)]);
  const analysis = context.analysis;
  const [mix] = project.musicAssetId ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${project.musicAssetId} AND status = 'READY'` : [];
  if (!mix || !analysis) throw AppError.badRequest('The song isn’t ready yet: upload it (and let it be analysed) on the Song stage first.');
  const rhythm = await rhythmFor(projectId, state, mix);
  const span = { start: context.songStart, end: context.songSeconds ?? analysis.duration };
  const { costs } = await getStudioSettings();
  // The song as the singer sings it: phrases (one breath each) with their heard timing.
  const phrases = phrasesOf(videoLinesOf(context, mv.lyrics));
  const result = await charged(auth, workspaceId, projectId, 'MV_LYRIC_READING', costs.mvChat, `Music video · ${project.title.slice(0, 50)}: song reading (lyric video)`, () =>
    readSafely({
      title: project.title,
      artist: mv.artistName,
      genre: mv.genre,
      bpm: analysis.bpm,
      key: analysis.key?.label ?? null,
      span,
      sections: analysis.sections,
      energy: analysis.energy,
      downbeats: analysis.downbeats,
      hits: rhythm?.hits ?? [],
      feel: analysis.feel ?? null,
      lines: phrases.map((phrase) => ({ start: phrase.start, end: phrase.end, text: phrase.text, sungFrom: phrase.heard ? phrase.start : null, sungTo: phrase.heard ? phrase.end : null, heard: phrase.heard ? phrase.words.length : 0 })),
      heardWords: phrases.some((phrase) => phrase.heard),
    }),
  );
  // The phrases it read are kept with it: its card and emphasis indices point into them.
  const reading: SongReading = { ...result, phrases, at: new Date().toISOString(), lyricsKey: lyricsKeyOf(context.lines) };
  await saveField(projectId, 'reading', reading);
  logger.info({ projectId, arc: reading.arc.length, cues: reading.cues.length }, 'song read for the lyric video');
  return lyricVideoView(auth, workspaceId, projectId);
}

export async function saveLyricVideoPlan(auth: AuthContext, workspaceId: string, projectId: string, plan: LyricVideoPlan) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const scenes = [...plan.scenes].sort((a, b) => a.start - b.start).filter((scene) => scene.end > scene.start + 0.2);
  if (!scenes.length) throw AppError.badRequest('A lyric video needs at least one scene.');
  const state = await stored(projectId);
  const status = state.output ? 'RENDERED' : 'DRAFT';
  let cards = plan.cards ?? null;
  let lyricsChanged = false;
  // The cards are the project's lyrics (lyricSync.ts): a correction made here reaches every scene, the film and the capture links.
  if (cards?.length) {
    try {
      const { lyrics, map } = await songMapping(projectId);
      const synced = lyricsFromCards(lyrics, cards, (state.plan?.cards as SyncCard[] | null | undefined) ?? null, map);
      if (synced) {
        cards = synced.cards as typeof cards;
        if (synced.changed) {
          await sql`UPDATE mv_projects SET lyrics = ${json(synced.lyrics)}, updated_at = now() WHERE project_id = ${projectId}`;
          lyricsChanged = true;
        }
      }
    } catch (error) {
      logger.warn({ err: error, projectId }, 'lyric video cards not synced to the lyrics');
    }
  }
  await saveStored(projectId, { ...state, status, plan: { ...plan, scenes, cards }, skippedAt: null });
  if (lyricsChanged) await lyricsMoved(projectId);
  // Saved as the artist edits (every second or so): just the new status, not the whole view.
  return { status, lyricsChanged };
}

/**
 * Cards saved before the two were one arrangement: the project's lyrics take the cards' words, line
 * breaks and timing (once; a no-op when they already match). On opening the lyric video, and for
 * every project at start-up and daily (server.ts). True when the lyrics changed.
 */
export async function syncStoredCards(projectId: string): Promise<boolean> {
  try {
    const state = await stored(projectId);
    const cards = state.plan?.cards;
    if (!state.plan || !cards?.length) return false;
    const { lyrics, map } = await songMapping(projectId);
    const synced = lyricsFromCards(lyrics, cards as SyncCard[], cards as SyncCard[], map);
    if (!synced?.changed) return false;
    await sql`UPDATE mv_projects SET lyrics = ${json(synced.lyrics)}, updated_at = now() WHERE project_id = ${projectId}`;
    await saveStored(projectId, { ...state, plan: { ...state.plan, cards: synced.cards as typeof cards } });
    await lyricsMoved(projectId);
    logger.info({ projectId, lines: synced.lyrics.lines.length }, 'project lyrics now follow the lyric video');
    return true;
  } catch (error) {
    logger.warn({ err: error, projectId }, 'lyric video cards not synced to the lyrics');
    return false;
  }
}

export async function syncAllStoredCards(): Promise<string> {
  const rows = await sql<{ projectId: string }[]>`
    SELECT project_id FROM mv_projects WHERE jsonb_typeof(lyric_video->'plan'->'cards') = 'array' AND jsonb_array_length(lyric_video->'plan'->'cards') > 0`;
  let changed = 0;
  for (const row of rows) if (await syncStoredCards(row.projectId)) changed += 1;
  return `${changed} of ${rows.length} lyric video project(s) synced to their lyrics`;
}

/** After the lyrics changed: every scene's words and the open capture links follow. */
async function lyricsMoved(projectId: string): Promise<void> {
  await refreshSceneLyrics(projectId);
  // Imported here: capture.ts imports this module.
  const { followLyrics } = await import('./capture.js');
  await followLyrics(projectId).catch((error: unknown) => logger.warn({ err: error, projectId }, 'capture links not updated to the lyrics'));
}

/**
 * The project's lyrics were edited elsewhere (the Lyrics editor): the arranged cards follow
 * (lyricSync.cardsFollow), then the capture links. Never throws.
 */
export async function lyricsEdited(projectId: string, before: Lyrics['lines']): Promise<void> {
  try {
    const state = await stored(projectId);
    const cards = state.plan?.cards;
    if (state.plan && cards?.length) {
      const { lyrics, map } = await songMapping(projectId);
      const [row] = await sql<{ songStart: number | null }[]>`SELECT (brief->>'songStart')::float8 AS song_start FROM studio_projects WHERE id = ${projectId}`;
      const spanStart = Math.max(0, row?.songStart ?? 0);
      const span = { start: spanStart, end: Math.max(spanStart + 5, ...cards.map((card) => card.end), ...(state.plan.scenes ?? []).map((scene) => scene.end)) };
      const next = cardsFollow(cards as SyncCard[], before, lyrics?.lines ?? [], map, span);
      if (next) await saveStored(projectId, { ...state, plan: { ...state.plan, cards: next as typeof cards } });
    }
  } catch (error) {
    logger.warn({ err: error, projectId }, 'lyric video cards did not follow the lyrics');
  }
  await lyricsMoved(projectId);
}

/** Skip the stage (or bring it back). */
export async function skipLyricVideo(auth: AuthContext, workspaceId: string, projectId: string, skip: boolean) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const state = await stored(projectId);
  await saveStored(projectId, { ...state, status: skip ? 'SKIPPED' : state.output ? 'RENDERED' : state.plan ? 'DRAFT' : 'NONE', skippedAt: skip ? new Date().toISOString() : null });
  return lyricVideoView(auth, workspaceId, projectId);
}

/**
 * The browser's render arrived (uploaded as a video asset): keep it as the project's lyric video,
 * with the export details written in, and remove the upload and any older lyric video.
 *
 * The browser mixes the song in itself (the artist downloads that file at once): then the streams
 * are copied as they are (seconds, whatever the length). A render without sound (no audio encoder
 * in that browser, or the song would not load) gets the same slice of the mix laid under it here.
 */
export async function finalizeLyricVideo(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  input: { assetId: string; start: number; durationSec: number; audioKbps?: 192 | 256 | 320 | undefined; details?: ExportDetails | undefined },
) {
  await access(auth, workspaceId, true);
  const { project } = await load(workspaceId, projectId);
  const [upload] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${input.assetId} AND project_id = ${projectId} AND role = 'VIDEO' AND status = 'READY'`;
  if (!upload) throw AppError.badRequest('The rendered video did not arrive. Render it again.');
  const dir = await mkdtemp(join(tmpdir(), 'lyric-video-'));
  try {
    const picture = join(dir, 'picture.mp4');
    await downloadToFile(upload.key, picture);
    const media = await probe(picture);
    const out = join(dir, 'lyric-video.mp4');
    const kbps = `${input.audioKbps ?? 256}k`;
    if (media.hasAudio) {
      // The song is already in it (mixed and faded in the browser): copied as it is. AAC is what
      // every player and distributor expects; another codec (Opus, from a browser without AAC) is
      // turned into AAC here.
      await ffmpeg([
        '-i', picture,
        '-map', '0:v:0', '-map', '0:a:0',
        '-c:v', 'copy',
        ...(media.audioCodec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', kbps, '-ar', '48000']),
        ...metadataArgs(input.details),
        '-movflags', '+faststart', out,
      ]);
    } else {
      const [mix] = project.musicAssetId ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${project.musicAssetId} AND status = 'READY'` : [];
      if (!mix) throw AppError.badRequest('The song is missing: upload it on the Song stage first.');
      const song = join(dir, 'song');
      await downloadToFile(mix.key, song);
      // The picture as rendered (no re-encode) over the same slice of the mix it was rendered against.
      await ffmpeg([
        '-i', picture,
        '-ss', Math.max(0, input.start).toFixed(3), '-i', song,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', kbps, '-ar', '48000',
        // The export dialog's details as the file's own tags (title, artist, release date, copyright, …).
        ...metadataArgs(input.details),
        // A short fade in (an excerpt may start mid-phrase) and out (it may end mid-song).
        '-af', 'afade=t=in:st=0:d=0.15,afade=t=out:st=' + Math.max(0, (media.durationSec || input.durationSec) - 1.5).toFixed(2) + ':d=1.5',
        '-shortest', '-movflags', '+faststart', out,
      ]);
    }
    const thumb = join(dir, 'thumb.jpg');
    await thumbnail(out, thumb, Math.min(4, (media.durationSec || 8) / 3));
    const stamp = Date.now();
    const folder = `${keys.studio(workspaceId, projectId)}/lyric-video`;
    const output: Output = {
      key: `${folder}/${stamp}.mp4`,
      thumbKey: `${folder}/${stamp}.jpg`,
      durationSec: +(media.durationSec || input.durationSec).toFixed(2),
      sizeBytes: (await stat(out)).size,
      width: media.width ?? 0,
      height: media.height ?? 0,
      renderedAt: new Date().toISOString(),
      ...(input.details ? { details: input.details } : {}),
    };
    await uploadFile(output.key, out, 'video/mp4');
    await uploadFile(output.thumbKey, thumb, 'image/jpeg');
    const state = await stored(projectId);
    const previous = state.output;
    await saveStored(projectId, { ...state, status: 'RENDERED', output, skippedAt: null });
    // The silent upload and the older lyric video are no longer needed.
    await sql`DELETE FROM studio_assets WHERE id = ${upload.id}`;
    await deleteObject(upload.key).catch(() => undefined);
    if (previous) await Promise.all([deleteObject(previous.key), deleteObject(previous.thumbKey)]).catch(() => undefined);
    await touch(projectId);
    logger.info({ projectId, seconds: output.durationSec, bytes: output.sizeBytes }, 'lyric video rendered');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return lyricVideoView(auth, workspaceId, projectId);
}

export async function deleteLyricVideo(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const state = await stored(projectId);
  if (state.output) await Promise.all([deleteObject(state.output.key), deleteObject(state.output.thumbKey)]).catch(() => undefined);
  await saveStored(projectId, { ...state, status: state.plan ? 'DRAFT' : 'NONE', output: null });
  return lyricVideoView(auth, workspaceId, projectId);
}

/**
 * Lyrics edited anywhere reach every scene: each scene's lyric (the words sung under it) is
 * re-read from the project's lyrics on the mix timeline. Never throws.
 */
export async function refreshSceneLyrics(projectId: string): Promise<number> {
  try {
    const context = await songContext(projectId, { analyse: false });
    if (!context.lines.length) return 0;
    const scenes = await sql<{ id: string; durationSec: number; lyric: string | null; approvedAt: Date | null; position: number }[]>`
      SELECT id, duration_sec, lyric, approved_at, position FROM studio_scenes WHERE project_id = ${projectId} AND COALESCE(edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY position`;
    const inVideo = scenes.some((scene) => scene.approvedAt) ? scenes.filter((scene) => scene.approvedAt) : scenes;
    const starts = sceneStarts(inVideo.map((scene) => ({ ...scene, durationSec: Number(scene.durationSec) })) as never);
    let changed = 0;
    for (const [index, scene] of inVideo.entries()) {
      const words = linesIn(context, starts[index] ?? 0, (starts[index] ?? 0) + Number(scene.durationSec))
        .map((line) => line.text.trim())
        .join(' / ')
        .slice(0, 300);
      if (words && words !== (scene.lyric ?? '')) {
        await sql`UPDATE studio_scenes SET lyric = ${words}, updated_at = now() WHERE id = ${scene.id}`;
        changed += 1;
      }
    }
    return changed;
  } catch (error) {
    logger.warn({ err: error, projectId }, 'scene lyrics not refreshed');
    return 0;
  }
}
