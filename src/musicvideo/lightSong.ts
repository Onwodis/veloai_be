/**
 * The light copy of a song, for capture links (lip sync and vibe). The phone downloads the whole song
 * before the first part can start, and an uploaded WAV (40+ MB) or a 320 kbps mix takes minutes on a
 * phone connection. A 128 kbps MP3 is about 1 MB a minute and sounds the same through headphones.
 *
 *   needsLight   not an MP3, or an MP3 over LIGHT_ABOVE
 *   AUTO         (super admin setting, studio settings `capture.lightSong`) the song is converted in
 *                the background after upload, after a mix render, or the first time the capture panel
 *                asks about it (songs uploaded before this existed)
 *   ASK          the creator is asked to upload an MP3 version before sending a link; optional, with a
 *                warning that the person will wait for the big file
 *
 * The copy sits beside the song (`<song key>.light.mp3`), named in the song's meta (lightKey,
 * lightSize, lightBy). Capture links keep the song's own key as their identity (vibe recordings are
 * matched to the mix by it) and only PLAY the light copy: it is looked up each time the page asks,
 * so a copy made after the link was sent is used too.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, mediaDuration } from '../media/ffmpeg.js';
import { deleteObject, downloadToFile, headObject, uploadFile } from '../services/storage.service.js';
import { trackUpload } from '../storage/ledger.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

/** An MP3 bigger than this is converted too (a 320 kbps song of 3.5 minutes is ~8 MB). */
export const LIGHT_ABOVE = 8 * 1024 ** 2;
/** The light copy's bitrate. */
const LIGHT_BITRATE = '128k';
/** An uploaded MP3 version may differ from the song by this much (encoders pad the ends a little). */
const LENGTH_SLACK = 1.0;
/** The biggest MP3 version accepted (a 10-minute song at 160 kbps is ~12 MB). */
export const LIGHT_MAX = 20 * 1024 ** 2;

const isMp3 = (asset: Pick<AssetRow, 'contentType' | 'name'>): boolean => /^audio\/(mpeg|mp3)$/i.test(asset.contentType) || /\.mp3$/i.test(asset.name);

/** True when the phone would download more than it needs. */
export function needsLight(asset: Pick<AssetRow, 'contentType' | 'name' | 'size'>): boolean {
  return !isMp3(asset) || Number(asset.size) > LIGHT_ABOVE;
}

export const lightKeyFor = (songKey: string): string => `${songKey}.light.mp3`;

/** The song's light copy, when it has its own (a song copied from another project carries the other's meta). */
export function lightOf(asset: Pick<AssetRow, 'key' | 'meta'>): { key: string; size: number | null; by: 'AUTO' | 'USER' } | null {
  const key = asset.meta?.lightKey;
  return key && key === lightKeyFor(asset.key) ? { key, size: asset.meta.lightSize ?? null, by: asset.meta.lightBy ?? 'AUTO' } : null;
}

/** Conversions running in this process (one per song). */
const converting = new Map<string, Promise<void>>();

export const isConverting = (assetId: string): boolean => converting.has(assetId);

/** The light copy capture links play for this song key (the song itself when it has none). */
export async function playableKey(songKey: string): Promise<{ key: string; light: boolean; size: number | null }> {
  const [asset] = await sql<Pick<AssetRow, 'key' | 'meta' | 'size'>[]>`SELECT key, meta, size FROM studio_assets WHERE key = ${songKey} LIMIT 1`;
  const light = asset ? lightOf(asset) : null;
  if (light) return { key: light.key, light: true, size: light.size };
  return { key: songKey, light: false, size: asset ? Number(asset.size) : null };
}

async function setLight(assetId: string, patch: Partial<AssetRow['meta']>, drop: (keyof AssetRow['meta'])[] = []): Promise<void> {
  // Merged in the database: a caption or duration written meanwhile is kept.
  await sql`UPDATE studio_assets SET meta = (coalesce(meta, '{}'::jsonb) - ${drop}::text[]) || ${json(patch)} WHERE id = ${assetId}`;
}

/**
 * Converts the song to its light MP3 in the background (AUTO), once. Never throws: a failure is noted
 * on the song (the capture panel shows it and offers an upload instead).
 */
export function queueLightCopy(assetId: string): void {
  if (converting.has(assetId)) return;
  const job = (async () => {
    const { capture } = await getStudioSettings();
    if (capture.lightSong !== 'AUTO') return;
    const [asset] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${assetId} AND status = 'READY'`;
    if (!asset?.key || lightOf(asset) || !needsLight(asset)) return;
    await makeLightCopy(asset);
  })()
    .catch(async (error: unknown) => {
      logger.warn({ err: error, assetId }, 'light song copy failed');
      await setLight(assetId, { lightFailed: 'The light copy could not be made from this file.' }).catch(() => undefined);
    })
    .finally(() => converting.delete(assetId));
  converting.set(assetId, job);
}

async function makeLightCopy(asset: AssetRow): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'light-song-'));
  try {
    const source = join(dir, 'song');
    const output = join(dir, 'light.mp3');
    await downloadToFile(asset.key, source);
    // Stereo 44.1 kHz, tags and cover art dropped; the Xing header lets browsers seek it exactly.
    await ffmpeg(['-i', source, '-vn', '-map_metadata', '-1', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', LIGHT_BITRATE, '-write_xing', '1', output]);
    const { size } = await stat(output);
    // Never "lighter" than the song itself (a small MP3 already): nothing to gain.
    if (size >= Number(asset.size)) {
      await setLight(asset.id, {}, ['lightFailed']);
      return;
    }
    const key = lightKeyFor(asset.key);
    await uploadFile(key, output, 'audio/mpeg');
    // Counted with the creator's files; over their storage the copy is dropped (the song still plays).
    await trackUpload(key, size, () => deleteObject(key));
    await setLight(asset.id, { lightKey: key, lightSize: size, lightBy: 'AUTO' }, ['lightFailed']);
    logger.info({ assetId: asset.id, from: Number(asset.size), to: size }, 'light song copy made');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The creator's own MP3 version, uploaded to `lightKeyFor(song.key)`: checked (an MP3, about the
 * song's length) and named as the song's light copy.
 */
export async function acceptLightUpload(asset: AssetRow): Promise<void> {
  const key = lightKeyFor(asset.key);
  const head = await headObject(key);
  if (!head) throw AppError.badRequest('The MP3 has not finished uploading.');
  if (head.size > LIGHT_MAX) {
    await deleteObject(key).catch(() => undefined);
    throw AppError.badRequest('That MP3 is too big to help: export it at 128 or 160 kbps and upload it again.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'light-check-'));
  try {
    const file = join(dir, 'light.mp3');
    await downloadToFile(key, file);
    const seconds = await mediaDuration(file).catch(() => 0);
    const reject = async (message: string): Promise<never> => {
      await deleteObject(key).catch(() => undefined);
      throw AppError.badRequest(message);
    };
    if (!seconds) await reject('That file could not be read as audio. Export the song as an MP3 and upload it again.');
    const expected = asset.meta.durationSec ?? 0;
    // The same song, not another version: the words light up on the song's own timing.
    if (expected && Math.abs(seconds - expected) > LENGTH_SLACK) {
      await reject(`That MP3 is ${clock(seconds)} long but the song the link uses is ${clock(expected)}${asset.role === 'MIX' ? ' (your edited mix: export the MP3 from the mix)' : ''}. Upload the MP3 of the same version.`);
    }
    await trackUpload(key, head.size, () => deleteObject(key));
    await setLight(asset.id, { lightKey: key, lightSize: head.size, lightBy: 'USER' }, ['lightFailed']);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The light copy goes with its song. */
export async function removeLightCopy(asset: Pick<AssetRow, 'key' | 'meta'>): Promise<void> {
  const light = lightOf(asset);
  if (light) await deleteObject(light.key);
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
