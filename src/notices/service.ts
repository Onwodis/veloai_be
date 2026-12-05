/**
 * In-app notices (table user_notices, mig 057): something happened to the user's account that they
 * must not miss, shown once as an alert on their next visit (and listed until they dismiss it).
 *
 *   TOKENS_ADDED / TOKENS_REMOVED   the team changed their balance by hand
 *   OFFER_RECEIVED                   someone offered them a project (copy or ownership)
 *   OFFER_ANSWERED                   their offer was accepted or declined
 *   HANDOVER_DONE / HANDOVER_FAILED  a copy / transfer / duplicate finished
 *   LYRIC_FIX                        a singer corrected a lyric on a performance-capture link
 *
 * Writing a notice never fails the action that caused it (logged instead).
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { json, sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';

export type NoticeKind = 'TOKENS_ADDED' | 'TOKENS_REMOVED' | 'OFFER_RECEIVED' | 'OFFER_ANSWERED' | 'HANDOVER_DONE' | 'HANDOVER_FAILED' | 'LYRIC_FIX';

export interface NoticeInput {
  kind: NoticeKind;
  title: string;
  body?: string;
  /** App path the alert's button opens (e.g. /dashboard/transfers). */
  link?: string | null;
  data?: Record<string, unknown>;
}

interface NoticeRow {
  id: string;
  kind: NoticeKind;
  title: string;
  body: string;
  link: string | null;
  data: Record<string, unknown>;
  createdAt: Date;
  seenAt: Date | null;
}

export async function notify(userId: string, notice: NoticeInput): Promise<void> {
  try {
    await sql`
      INSERT INTO user_notices (user_id, kind, title, body, link, data)
      VALUES (${userId}, ${notice.kind}, ${notice.title.slice(0, 200)}, ${(notice.body ?? '').slice(0, 2000)}, ${notice.link ?? null}, ${json(notice.data ?? {})})`;
  } catch (error) {
    logger.warn({ err: error, userId, kind: notice.kind }, 'notice not saved');
  }
}

const view = (row: NoticeRow) => ({
  id: row.id,
  kind: row.kind,
  title: row.title,
  body: row.body,
  link: row.link,
  data: row.data,
  createdAt: row.createdAt.toISOString(),
  seen: Boolean(row.seenAt),
});
export type NoticeView = ReturnType<typeof view>;

/** Unseen notices first (oldest first, so they play in order), then the last few seen ones. */
export async function myNotices(auth: AuthContext): Promise<{ unseen: NoticeView[]; recent: NoticeView[] }> {
  const [unseen, recent] = await Promise.all([
    sql<NoticeRow[]>`SELECT * FROM user_notices WHERE user_id = ${auth.userId} AND seen_at IS NULL ORDER BY created_at LIMIT 20`,
    sql<NoticeRow[]>`SELECT * FROM user_notices WHERE user_id = ${auth.userId} AND seen_at IS NOT NULL ORDER BY created_at DESC LIMIT 10`,
  ]);
  return { unseen: unseen.map(view), recent: recent.map(view) };
}

export async function markSeen(auth: AuthContext, ids: string[]): Promise<{ marked: number }> {
  if (ids.length === 0) return { marked: 0 };
  const rows = await sql`UPDATE user_notices SET seen_at = now() WHERE user_id = ${auth.userId} AND id = ANY(${ids}::uuid[]) AND seen_at IS NULL RETURNING id`;
  return { marked: rows.length };
}
