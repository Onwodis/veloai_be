/**
 * A short-lived Redis cache in front of hot, repeated database reads (every request's workspace
 * membership, the studio's "did anything change?" poll, the public site media), so polling pages and
 * several open tabs stop hitting Postgres for the same answer.
 *
 *   cached(key, ttl, load)   the cached value, else load() (stored when not null).
 *   uncache(...keys)         forget values after a write that changes them.
 *
 * Redis is never in the way: a read or write that takes longer than 150 ms (Redis slow or down) is
 * skipped and the database answers, exactly as without the cache.
 */
import { redis } from '../config/redis.js';
import { logger } from './logger.js';

const TIMEOUT_MS = 150;
const PREFIX = 'hc:';

function quick<T>(work: Promise<T>): Promise<T | null> {
  return Promise.race([work, new Promise<null>((resolve) => setTimeout(() => resolve(null), TIMEOUT_MS).unref())]).catch(() => null);
}

export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T | null>): Promise<T | null> {
  const ready = redis.status === 'ready';
  if (ready) {
    const hit = await quick(redis.get(PREFIX + key));
    if (hit !== null) {
      try {
        return JSON.parse(hit) as T;
      } catch {
        /* a corrupt entry: load it again */
      }
    }
  }
  const value = await load();
  if (ready && value !== null && value !== undefined) {
    void quick(redis.set(PREFIX + key, JSON.stringify(value), 'EX', Math.max(1, Math.round(ttlSeconds)))).then((done) => {
      if (done === null) logger.debug({ key }, 'hot cache: write skipped');
    });
  }
  return value;
}

export async function uncache(...keys: string[]): Promise<void> {
  if (!keys.length || redis.status !== 'ready') return;
  await quick(redis.del(...keys.map((key) => PREFIX + key)));
}
