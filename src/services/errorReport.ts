/**
 * Failure reports to the super admins: when a render or an unexpected server error fails, every super
 * admin gets an email with the full detail: the error chain with its stack trace, ffmpeg's own last
 * lines (FfmpegError.stderrTail), and the job's context (project, clip, range, settings, step).
 *
 *   on / off      Admin › Mail (platform_settings "error-alert"; on unless switched off)
 *   no floods     the same failure (area + first line) is mailed once per 15 minutes; repeats in
 *                 between are counted and reported with the next one
 *   never throws  a report that cannot be sent only logs
 */
import { z } from 'zod';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { FfmpegError } from '../media/ffmpeg.js';
import { json, sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';
import { sendMail } from './mail/mail.service.js';
import { errorReportMail } from './mail/templates.js';

export const errorAlertSchema = z.strictObject({ enabled: z.boolean() });

export async function getErrorAlert(): Promise<{ enabled: boolean; updatedAt: string | null; updatedBy: string | null }> {
  const [row] = await sql<{ value: unknown; updatedAt: Date | null; updatedBy: string | null }[]>`
    SELECT s.value, s.updated_at, u.display_name AS updated_by FROM platform_settings s LEFT JOIN users u ON u.id = s.updated_by_id WHERE s.key = 'error-alert'`.catch(() => []);
  const parsed = errorAlertSchema.safeParse(row?.value);
  return { enabled: parsed.success ? parsed.data.enabled : true, updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null, updatedBy: row?.updatedBy ?? null };
}

export async function saveErrorAlert(input: z.infer<typeof errorAlertSchema>, actorId: string): Promise<Awaited<ReturnType<typeof getErrorAlert>>> {
  const value = errorAlertSchema.parse(input);
  await sql`
    INSERT INTO platform_settings (key, value, updated_by_id, updated_at) VALUES ('error-alert', ${json(value)}, ${actorId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`;
  logger.info({ actorId, enabled: value.enabled }, 'error reports switched');
  return getErrorAlert();
}

/** The whole error: each cause in the chain with its stack, and ffmpeg's last lines when it was ffmpeg. */
export function describeError(error: unknown): { first: string; trace: string; ffmpeg: string } {
  const lines: string[] = [];
  let ffmpeg = '';
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof Error) {
      lines.push(`${depth ? 'Caused by: ' : ''}${current.stack ?? `${current.name}: ${current.message}`}`);
      if (current instanceof FfmpegError && !ffmpeg) ffmpeg = current.stderrTail;
      const extra = Object.fromEntries(Object.entries(current).filter(([key]) => !['stack', 'message', 'name', 'cause', 'stderrTail'].includes(key)));
      if (Object.keys(extra).length) lines.push(`  fields: ${safeJson(extra)}`);
      current = (current as { cause?: unknown }).cause;
    } else {
      lines.push(`${depth ? 'Caused by: ' : ''}${typeof current === 'string' ? current : safeJson(current)}`);
      current = null;
    }
  }
  const first = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { first: first.split('\n')[0]!.slice(0, 300), trace: lines.join('\n').slice(0, 20000), ffmpeg: ffmpeg.slice(-8000) };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item), 2);
  } catch {
    return String(value);
  }
}

/** A sample report (a real error with its trace) to one address. */
export async function sendErrorSample(to: string): Promise<void> {
  const cause = new Error('ffmpeg exited with code 1');
  const error = new Error('Sample: the export could not be rendered', { cause });
  const { first, trace } = describeError(error);
  await sendMail(
    to,
    errorReportMail({
      area: 'Sample',
      title: 'what a failure report looks like',
      summary: first,
      when: new Date().toISOString(),
      repeats: 1,
      blocks: [
        { label: 'Context', body: safeJson({ clipId: '…', projectId: '…', step: 'render', settings: { aspect: '16:9', size: '1080p' } }) },
        { label: 'Error trace', body: trace },
        { label: 'ffmpeg (last lines)', body: '[Parsed_xfade_3 @ 0x…] First input link main timebase (1/1000000) do not match the corresponding second input link xfade timebase (1/24)\nError reinitializing filters!' },
      ],
    }),
  );
}

const recent = new Map<string, { at: number; repeats: number }>();
const QUIET_MS = 15 * 60_000;

/**
 * Report a failure to the super admins (best effort, never throws). `context` is anything that helps
 * reproduce it (ids, range, settings, the step it reached).
 */
export async function reportError(report: { area: string; title: string; error: unknown; context?: Record<string, unknown>; url?: string }): Promise<void> {
  try {
    const { first, trace, ffmpeg } = describeError(report.error);
    const key = `${report.area}|${first.slice(0, 160)}`;
    const now = Date.now();
    const seen = recent.get(key);
    if (seen && now - seen.at < QUIET_MS) {
      seen.repeats += 1;
      return;
    }
    recent.set(key, { at: now, repeats: 0 });
    if (recent.size > 500) for (const [old, entry] of recent) if (now - entry.at > QUIET_MS) recent.delete(old);
    if (!(await getErrorAlert()).enabled) return;
    const admins = await prisma.user.findMany({ where: { role: 'SUPER_ADMIN' }, select: { email: true } });
    if (!admins.length) return;
    const mail = errorReportMail({
      area: report.area,
      title: report.title,
      summary: first,
      when: `${new Date(now).toISOString()} · ${env.NODE_ENV ?? 'unknown'} · pid ${process.pid}`,
      repeats: (seen?.repeats ?? 0) + 1,
      blocks: [
        { label: 'Context', body: report.context ? safeJson(report.context) : '' },
        { label: 'Error trace', body: trace },
        { label: 'ffmpeg (last lines)', body: ffmpeg },
      ],
      ...(report.url ? { url: report.url } : {}),
    });
    await Promise.all(admins.map((admin) => sendMail(admin.email, mail).catch((error: unknown) => logger.warn({ err: error }, 'error report email failed'))));
  } catch (error) {
    logger.warn({ err: error, area: report.area }, 'error report not sent');
  }
}
