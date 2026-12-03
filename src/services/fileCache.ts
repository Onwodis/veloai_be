/**
 * Server-side disk cache for storage objects.
 *
 * The server reads the same files again and again: the song for the analysis, the rhythm, the
 * polish and every assembly; takes for each assembly; reference photos for every shot. Each read
 * was a full download from the bucket (a 45 MB WAV took 45 s on a slow link). Now the first read
 * fills the cache and later reads copy the local file.
 *
 * Never stale: every use is checked against the object's ETag first (one HEAD request, no
 * transfer), so a file written again under the same key is downloaded again. Size-capped
 * (FILE_CACHE_MB, default 2048): the least recently used files go first. Any cache trouble (disk
 * full, permissions) falls back to the plain download: the cache can only make things faster.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';

const ROOT = join(process.env['FILE_CACHE_DIR']?.trim() || tmpdir(), 'reelest-file-cache');
const LIMIT = Math.max(64, Number(process.env['FILE_CACHE_MB'] ?? 2048) || 2048) * 1024 * 1024;
/** Fills in progress (two jobs wanting the same song share one download). */
const filling = new Map<string, Promise<string>>();
let lastSweep = 0;

const hash = (value: string): string => createHash('sha1').update(value).digest('hex');

/** The cache entry for one version of one object. */
const entryOf = (key: string, etag: string): string => join(ROOT, `${hash(key)}-${hash(etag).slice(0, 16)}`);

/**
 * Puts the object at `dest`, from the cache when this exact version is there, else through `fill`
 * (which downloads it to the path it is given), keeping a copy for next time.
 */
export async function throughCache(key: string, version: { etag: string; size: number }, dest: string, fill: (path: string) => Promise<void>): Promise<'hit' | 'miss'> {
  const entry = entryOf(key, version.etag);
  const cached = await stat(entry).catch(() => null);
  if (cached && cached.size === version.size) {
    await copyFile(entry, dest, constants.COPYFILE_FICLONE);
    // Recently used = kept longest.
    void utimes(entry, new Date(), new Date()).catch(() => undefined);
    return 'hit';
  }
  let pending = filling.get(entry);
  if (!pending) {
    pending = (async () => {
      await mkdir(ROOT, { recursive: true });
      const part = `${entry}.${process.pid}.${Date.now()}.part`;
      try {
        await fill(part);
        const size = (await stat(part)).size;
        if (size !== version.size) throw new Error(`cache fill size mismatch (${size} of ${version.size} bytes)`);
        await rename(part, entry);
        return entry;
      } catch (error) {
        await rm(part, { force: true }).catch(() => undefined);
        throw error;
      }
    })().finally(() => filling.delete(entry));
    filling.set(entry, pending);
  }
  await copyFile(await pending, dest, constants.COPYFILE_FICLONE);
  void sweep();
  return 'miss';
}

/** Keeps the cache under its cap: least recently used files out first (at most once a minute). */
async function sweep(): Promise<void> {
  if (Date.now() - lastSweep < 60_000) return;
  lastSweep = Date.now();
  try {
    const names = (await readdir(ROOT)).filter((name) => !name.endsWith('.part'));
    const files = (await Promise.all(names.map(async (name) => ({ path: join(ROOT, name), info: await stat(join(ROOT, name)).catch(() => null) })))).flatMap((file) =>
      file.info ? [{ path: file.path, size: file.info.size, used: file.info.mtimeMs }] : [],
    );
    let total = files.reduce((sum, file) => sum + file.size, 0);
    if (total <= LIMIT) return;
    files.sort((a, b) => a.used - b.used);
    for (const file of files) {
      if (total <= LIMIT * 0.85) break;
      await rm(file.path, { force: true }).catch(() => undefined);
      total -= file.size;
    }
    logger.info({ totalMb: Math.round(total / 1048576), limitMb: Math.round(LIMIT / 1048576) }, 'file cache trimmed');
  } catch (error) {
    logger.warn({ err: error }, 'file cache sweep failed (non-fatal)');
  }
}
