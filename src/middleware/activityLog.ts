/**
 * CRUD audit trail.
 *
 * Every /api/v1 request is mapped to a CRUD action by HTTP method
 * (POST→CREATE, GET→READ, PUT/PATCH→UPDATE, DELETE→DELETE) and written to
 * `activity_logs` once the response has finished, so logging never delays
 * the response. Noise that would drown the log is skipped: token refresh,
 * visit beacons, the engagement beacon and the log viewer reading itself.
 *
 * Two kinds of successful reads made most of the table (62k rows in 26 days for two people):
 * anonymous public reads (the landing page's media) and the dashboard's polling (wallet, notices,
 * render progress). They are SAMPLED, not dropped: one row per person (or IP) and route every five
 * minutes, which still shows who is around and which routes are busy. Failures are always written.
 *
 * Rows are buffered and written in one insert every two seconds (or at 200 rows), not one insert per
 * request; the buffer is flushed on shutdown (flushActivityLog).
 */
import type { ActivityAction, Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';

const ACTION_BY_METHOD: Record<string, ActivityAction> = {
  POST: 'CREATE',
  GET: 'READ',
  PUT: 'UPDATE',
  PATCH: 'UPDATE',
  DELETE: 'DELETE',
};

const SKIP = [/^\/api\/v1\/auth\/refresh$/, /^\/api\/v1\/analytics\/visit$/, /^\/api\/v1\/analytics\/engagement$/, /^\/api\/v1\/admin\/logs/];

/** The dashboard's polling reads (the same list admin360/metrics.ts leaves out of sessions). */
export const POLLING = /(\/tokens\/wallet|\/me\/notices|\/overview-stats|\/backups\/[^/]+$|\/pushes\/[^/]+$|\/clips\/[^/]+$|\/prologue$|\/lyric-video$|\/captures$|\/storage\/?$|\/me\/device)/;

const SAMPLE_MS = 5 * 60_000;
const FLUSH_MS = 2_000;
const FLUSH_AT = 200;
const BUFFER_MAX = 5_000;

const sampled = new Map<string, number>();
let buffer: Prisma.ActivityLogCreateManyInput[] = [];
let timer: NodeJS.Timeout | null = null;

/** True when this successful read was already logged for this person (or IP) and route in the last five minutes. */
function seenRecently(key: string, now: number): boolean {
  const last = sampled.get(key);
  if (last !== undefined && now - last < SAMPLE_MS) return true;
  sampled.set(key, now);
  if (sampled.size > 20_000) for (const [entry, at] of sampled) if (now - at >= SAMPLE_MS) sampled.delete(entry);
  return false;
}

/** Writes what is buffered in one insert. */
export async function flushActivityLog(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!buffer.length) return;
  const rows = buffer;
  buffer = [];
  try {
    await prisma.activityLog.createMany({ data: rows });
  } catch (error) {
    // One row of a user deleted meanwhile (foreign key) fails the whole insert: keep the rest, unattributed.
    if ((error as { code?: string }).code === 'P2003') {
      await prisma.activityLog.createMany({ data: rows.map((row) => ({ ...row, userId: null })) }).catch((retry: unknown) => logger.error({ err: retry, rows: rows.length }, 'activity log write failed'));
      return;
    }
    logger.error({ err: error, rows: rows.length }, 'activity log write failed');
  }
}

function enqueue(row: Prisma.ActivityLogCreateManyInput): void {
  // A database outage must not grow memory without end: past the cap the oldest rows go.
  if (buffer.length >= BUFFER_MAX) buffer.shift();
  buffer.push(row);
  if (buffer.length >= FLUSH_AT) void flushActivityLog();
  else if (!timer) {
    timer = setTimeout(() => void flushActivityLog(), FLUSH_MS);
    timer.unref();
  }
}

export function activityLog(req: Request, res: Response, next: NextFunction): void {
  const action = ACTION_BY_METHOD[req.method];
  const path = req.originalUrl.split('?')[0] ?? req.originalUrl;
  if (!action || SKIP.some((pattern) => pattern.test(path))) {
    next();
    return;
  }

  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const routePath = (req.route as { path?: string } | undefined)?.path;
    const route = routePath ? `${req.baseUrl}${routePath}`.slice(0, 255) : null;
    const userId = req.auth?.userId ?? null;
    if (action === 'READ' && res.statusCode < 400 && (!userId || POLLING.test(path)) && seenRecently(`${userId ?? req.ip ?? '-'}|${route ?? path}`, Date.now())) return;

    const userAgent = req.get('user-agent');
    enqueue({
      userId,
      action,
      method: req.method,
      path: path.slice(0, 512),
      route,
      statusCode: res.statusCode,
      durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
      ipAddress: req.ip ?? null,
      userAgent: userAgent ? userAgent.slice(0, 512) : null,
      requestId: String(req.id).slice(0, 64),
      createdAt: new Date(),
    });
  });
  next();
}
