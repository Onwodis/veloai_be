/**
 * Smaller copies of an exported file (the film, the lyric video, a clip): the master stays as it
 * is (release quality, often large), and a lighter copy is made on demand for WhatsApp, email or a
 * quick preview, at a lower resolution (1080p / 720p / 480p) and / or a harder squeeze (Best,
 * Balanced, Small, Smallest: the same shares of the full bitrate the lyric video export uses).
 *
 * One copy per (source file, resolution, squeeze), kept under the project's own storage (so it
 * counts towards it, and goes with the project) at …/smaller/; a copy is reused while it exists
 * and copies older than 7 days are tidied away whenever a new one is made. Making one is a job:
 * the request starts it (or answers with its progress, or the finished link), and the page asks
 * again every few seconds. At most two run at once on the server.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import { deleteObject, downloadToFile, headObject, keys, listObjects, readUrl, uploadFile } from '../services/storage.service.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

export const QUALITIES = ['full', 'hd', 'sd'] as const;
export const COMPRESSIONS = ['best', 'balanced', 'small', 'smallest'] as const;
export type Quality = (typeof QUALITIES)[number];
export type Compression = (typeof COMPRESSIONS)[number];
export const smallerSchema = z.strictObject({ quality: z.enum(QUALITIES), compression: z.enum(COMPRESSIONS) });

const SHORT_SIDE: Record<Quality, number> = { full: 1080, hd: 720, sd: 480 };
const LABEL: Record<Quality, string> = { full: '1080p', hd: '720p', sd: '480p' };
/** Full bitrate per resolution (bits a second), as in the lyric video export. */
const BITRATE: Record<Quality, number> = { full: 6_000_000, hd: 4_000_000, sd: 2_200_000 };
const SHARE: Record<Compression, number> = { best: 1, balanced: 0.6, small: 0.38, smallest: 0.22 };
const AUDIO_BPS = 160_000;
const KEEP_DAYS = 7;
const MAX_RUNNING = 2;

export interface SmallerSource {
  key: string;
  durationSec: number | null;
  sizeBytes: number | null;
  /** The download name of the source, without .mp4. */
  baseName: string;
}

export type SmallerState =
  | { state: 'working'; progress: number; queued: boolean }
  | { state: 'ready'; url: string; fileName: string; sizeBytes: number }
  | { state: 'failed'; error: string };

interface Job {
  progress: number;
  queued: boolean;
  error: string | null;
  done: Promise<void>;
  finishedAt: number | null;
}

const jobs = new Map<string, Job>();
let running = 0;
const waiting: (() => void)[] = [];

async function slot(): Promise<() => void> {
  if (running >= MAX_RUNNING) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  return () => {
    running -= 1;
    waiting.shift()?.();
  };
}

const folder = (workspaceId: string, projectId: string): string => `${keys.studio(workspaceId, projectId)}/smaller`;
const copyKey = (workspaceId: string, projectId: string, source: string, quality: Quality, compression: Compression): string =>
  `${folder(workspaceId, projectId)}/${createHash('sha1').update(source).digest('hex').slice(0, 16)}-${quality}-${compression}.mp4`;
const copyName = (source: SmallerSource, quality: Quality, compression: Compression): string =>
  `${source.baseName} (${LABEL[quality]}${compression === 'best' ? '' : `, ${compression}`}).mp4`;

/** Bits a second for the picture: the target, never above ~90% of what the source itself uses. */
function videoBitrate(source: SmallerSource, quality: Quality, compression: Compression): number {
  const target = BITRATE[quality] * SHARE[compression];
  const sourceBps = source.sizeBytes && source.durationSec ? (source.sizeBytes * 8) / source.durationSec - AUDIO_BPS : null;
  return Math.round(Math.max(300_000, sourceBps ? Math.min(target, sourceBps * 0.9) : target));
}

/** The estimated size of each option, for the picker (bytes). */
export function smallerEstimates(source: SmallerSource): Record<Quality, Record<Compression, number>> | null {
  if (!source.durationSec) return null;
  const seconds = source.durationSec;
  return Object.fromEntries(
    QUALITIES.map((quality) => [quality, Object.fromEntries(COMPRESSIONS.map((compression) => [compression, Math.round(((videoBitrate(source, quality, compression) + AUDIO_BPS) * seconds) / 8 * 1.01)]))]),
  ) as Record<Quality, Record<Compression, number>>;
}

async function tidy(workspaceId: string, projectId: string): Promise<void> {
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  const old = (await listObjects(`${folder(workspaceId, projectId)}/`)).filter((item) => item.modified && item.modified.getTime() < cutoff);
  await Promise.all(old.map((item) => deleteObject(item.key)));
}

/** Removes every smaller copy made from this source file (it was re-tagged or deleted). */
export async function forgetSmallerCopies(workspaceId: string, projectId: string, source: string): Promise<void> {
  const prefix = `${folder(workspaceId, projectId)}/${createHash('sha1').update(source).digest('hex').slice(0, 16)}-`;
  const made = await listObjects(prefix).catch(() => []);
  await Promise.all(made.map((item) => deleteObject(item.key)));
}

async function make(workspaceId: string, projectId: string, source: SmallerSource, quality: Quality, compression: Compression, key: string, job: Job): Promise<void> {
  const release = await slot();
  job.queued = false;
  const dir = await mkdtemp(join(tmpdir(), 'smaller-'));
  try {
    const input = join(dir, 'in.mp4');
    const out = join(dir, 'out.mp4');
    await downloadToFile(source.key, input);
    const info = await probe(input);
    const short = Math.min(info.width, info.height);
    const target = SHORT_SIDE[quality];
    const scale = short > target ? [info.width >= info.height ? `scale=-2:${target}:flags=lanczos` : `scale=${target}:-2:flags=lanczos`] : [];
    const bps = videoBitrate({ ...source, durationSec: source.durationSec ?? info.durationSec }, quality, compression);
    await ffmpeg(
      [
        '-i', input,
        '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0',
        ...(scale.length ? ['-vf', scale.join(',')] : []),
        '-c:v', 'libx264', '-preset', 'medium', '-b:v', String(bps), '-maxrate', String(Math.round(bps * 1.5)), '-bufsize', String(bps * 2), '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', String(AUDIO_BPS), '-ar', '48000',
        '-movflags', '+faststart', out,
      ],
      { onProgress: (seconds) => (job.progress = Math.min(0.97, seconds / Math.max(1, info.durationSec))) },
    );
    await uploadFile(key, out, 'video/mp4');
    job.progress = 1;
    logger.info({ projectId, quality, compression, bytes: (await stat(out)).size }, 'smaller copy made');
    void tidy(workspaceId, projectId).catch(() => undefined);
  } catch (error) {
    logger.warn({ err: error, projectId, quality, compression }, 'smaller copy failed');
    job.error = 'The smaller copy could not be made. Try again, or pick another size.';
    await deleteObject(key).catch(() => undefined);
  } finally {
    release();
    job.finishedAt = Date.now();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Starts the copy, or says how far it is, or gives the finished link (asked again until ready). */
export async function smallerCopy(workspaceId: string, projectId: string, source: SmallerSource, quality: Quality, compression: Compression): Promise<SmallerState> {
  const key = copyKey(workspaceId, projectId, source.key, quality, compression);
  const fileName = copyName(source, quality, compression);
  const job = jobs.get(key);
  if (job && job.finishedAt === null) return { state: 'working', progress: job.progress, queued: job.queued };
  if (job?.error) {
    jobs.delete(key);
    return { state: 'failed', error: job.error };
  }
  const made = await headObject(key);
  if (made) {
    jobs.delete(key);
    return { state: 'ready', url: await readUrl(key, fileName), fileName, sizeBytes: made.size };
  }
  if (!source.key) throw AppError.notFound('Exported file');
  const fresh: Job = { progress: 0, queued: running >= MAX_RUNNING, error: null, done: Promise.resolve(), finishedAt: null };
  fresh.done = make(workspaceId, projectId, source, quality, compression, key, fresh);
  jobs.set(key, fresh);
  // Finished jobs are forgotten after a while (the file itself is what counts).
  void fresh.done.then(() => setTimeout(() => jobs.get(key) === fresh && jobs.delete(key), 10 * 60_000).unref());
  return { state: 'working', progress: 0, queued: fresh.queued };
}
