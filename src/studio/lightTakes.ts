/**
 * Light playback copies of takes (what film editors call proxies).
 *
 * A take is a master: 1080p at 18-56 Mbit/s, up to 39 MB for 5 seconds. Playing a storyboard from masters
 * means hundreds of megabytes to bring to the laptop and several heavy streams decoded at once: the
 * picture stutters however close the files are. Each picked take therefore gets a 720p copy of about
 * 1-2 MB, quick to decode and to seek (a keyframe every second, no B-frames, no sound: the song is the clock).
 *
 *   where    beside the take's video (`<video key>.light.mp4`), so deleting the take deletes it too
 *   when     the first time a project is opened with picked takes that have none, in the background, one
 *            at a time, on its own queue (a paid take never waits for it)
 *   use      the storyboard, the timeline and the playback screen; exports and downloads use the masters
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { ffmpeg } from '../media/ffmpeg.js';
import { deleteObject, downloadToFile, headObject, uploadFile } from '../services/storage.service.js';
import { trackUpload } from '../storage/ledger.js';
import { logger } from '../utils/logger.js';
import { sql } from './sql.js';

export const lightKeyOf = (videoKey: string): string => `${videoKey}.light.mp4`;
/** Written instead of a copy that could not be made, so it is not tried on every visit. */
const failedKeyOf = (videoKey: string): string => `${videoKey}.light.failed`;

/** Pure: the copy to play, whether one is still to come, or neither (made from another video counts as none). */
export function lightState(videoKey: string | null, lightKey: string | null | undefined): { key: string | null; pending: boolean } {
  if (!videoKey) return { key: null, pending: false };
  if (lightKey === lightKeyOf(videoKey)) return { key: lightKey, pending: false };
  return { key: null, pending: lightKey !== failedKeyOf(videoKey) };
}

/** Pure: the encode. 720p on the short side (never enlarged), capped so a busy shot stays light. */
export const lightArgs = (source: string, output: string): string[] => [
  '-y', '-i', source, '-an', '-map_metadata', '-1',
  '-vf', "scale=w='if(gte(iw,ih),-2,min(720,iw))':h='if(gte(iw,ih),min(720,ih),-2)'",
  '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'fastdecode', '-crf', '23', '-maxrate', '3000k', '-bufsize', '3000k',
  '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-bf', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output,
];

async function make(videoKey: string): Promise<void> {
  const key = lightKeyOf(videoKey);
  // A copied scene brings the file with it.
  if (await headObject(key).catch(() => null)) return;
  const dir = await mkdtemp(join(tmpdir(), 'light-take-'));
  try {
    const source = join(dir, 'take.mp4');
    const output = join(dir, 'light.mp4');
    await downloadToFile(videoKey, source);
    await ffmpeg(lightArgs(source, output));
    const { size } = await stat(output);
    await uploadFile(key, output, 'video/mp4');
    await trackUpload(key, size, () => deleteObject(key));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Every picked take of the project without a copy, one after the other (takes picked meanwhile included). */
export async function runLightTakes(projectId: string): Promise<number> {
  let made = 0;
  const tried = new Set<string>();
  for (;;) {
    const [take] = await sql<{ id: string; videoKey: string }[]>`
      SELECT t.id, t.video_key FROM studio_takes t JOIN studio_scenes s ON s.id = t.scene_id
      WHERE t.project_id = ${projectId} AND t.status = 'READY' AND t.video_key IS NOT NULL AND NOT (t.id = ANY(${[...tried]}::uuid[]))
        AND (t.id = s.selected_take_id OR s.selected_take_id IS NULL)
        AND (t.light_key IS NULL OR t.light_key NOT IN (t.video_key || '.light.mp4', t.video_key || '.light.failed'))
      ORDER BY s.position, t.created_at LIMIT 1`;
    if (!take) return made;
    tried.add(take.id);
    const key = await make(take.videoKey).then(
      () => lightKeyOf(take.videoKey),
      (error: unknown) => {
        logger.warn({ err: error, takeId: take.id }, 'light copy of a take not made; the storyboard plays the take itself');
        return failedKeyOf(take.videoKey);
      },
    );
    // Only for the video it was made from (the take may have been replaced meanwhile).
    await sql`UPDATE studio_takes SET light_key = ${key} WHERE id = ${take.id} AND video_key = ${take.videoKey}`;
    made += 1;
  }
}

/* ------------------------------------------------------------------ its own queue */

const QUEUE = `${env.APP_SLUG}-light`;
const connection = (): Redis => new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false });
let queue: Queue | null = null;
let worker: Worker | null = null;
/** What was last asked for per project: the same missing copies are asked for once, not on every view. */
const asked = new Map<string, string>();

/** Asks for the copies a view found missing. Never throws and never waits. */
export function wantLightTakes(projectId: string, missing: readonly string[]): void {
  if (!missing.length) return;
  const signature = missing.join(',');
  if (asked.get(projectId) === signature) return;
  if (asked.size > 500) asked.clear();
  asked.set(projectId, signature);
  void (async () => {
    queue ??= new Queue(QUEUE, { connection: connection(), defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true } });
    // One job per project: while it runs it also finds takes picked after it started.
    await queue.add('light', { projectId }, { jobId: `light-${projectId}` });
  })().catch((error: unknown) => {
    asked.delete(projectId);
    logger.warn({ err: error, projectId }, 'light copies not queued');
  });
}

export function startLightWorker(): void {
  worker ??= new Worker(QUEUE, async (job) => runLightTakes((job.data as { projectId: string }).projectId), { connection: connection(), concurrency: 1, lockDuration: 5 * 60_000 });
  worker.on('failed', (job, error) => logger.warn({ err: error, jobId: job?.id }, 'light copies stopped'));
}

export async function stopLightWorker(): Promise<void> {
  await Promise.allSettled([worker?.close(), queue?.close()]);
}
