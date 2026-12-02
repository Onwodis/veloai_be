/**
 * A super admin changed a workspace's balance by hand (Tokens → Adjust, or a user's 360 page):
 * the user gets an email AND an in-app alert on their next visit, so free tokens are never a
 * silent surprise and a correction is never hidden. The admin sees who was told.
 */
import { env } from '../config/env.js';
import { sendMail } from '../services/mail/mail.service.js';
import { tokensAddedMail, tokensRemovedMail } from '../services/mail/templates.js';
import { sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';
import { notify } from './service.js';

const count = (value: number): string => new Intl.NumberFormat('en-US').format(Math.abs(Math.round(value)));

export interface TokenAnnouncement {
  /** Who got the email. */
  emailed: string[];
  /** In-app alerts written. */
  notified: number;
  /** The email couldn't be sent (the balance change itself still stands). */
  mailError: string | null;
}

export async function announceTokenChange(input: { workspaceId: string; amount: number; note: string; balance: number; userId?: string | undefined }): Promise<TokenAnnouncement> {
  if (input.amount === 0) return { emailed: [], notified: 0, mailError: null };
  // The named user (a 360 page), else every owner of the workspace.
  const people = await sql<{ id: string; email: string; workspace: string }[]>`
    SELECT u.id, u.email, w.name AS workspace FROM workspace_members m
    JOIN users u ON u.id = m.user_id JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.workspace_id = ${input.workspaceId} AND u.deleted_at IS NULL
      AND ${input.userId ? sql`m.user_id = ${input.userId}` : sql`m.role = 'OWNER'`}`;
  const added = input.amount > 0;
  // The ledger note carries "Free tokens: …" / "Removed by super admin: …": the user sees only the reason.
  const reason = input.note.replace(/^(Free tokens:?|Removed by super admin:?)\s*/i, '').trim();
  const result: TokenAnnouncement = { emailed: [], notified: 0, mailError: null };
  for (const person of people) {
    await notify(person.id, {
      kind: added ? 'TOKENS_ADDED' : 'TOKENS_REMOVED',
      title: added ? `${count(input.amount)} tokens were added to your account` : `${count(input.amount)} tokens were removed from your balance`,
      body: added
        ? `The team added ${count(input.amount)} tokens${reason ? ` (${reason})` : ''}. Your balance is now ${count(input.balance)} tokens.`
        : `The team corrected your balance by ${count(input.amount)} tokens${reason ? ` (${reason})` : ''}. It is now ${count(input.balance)} tokens.`,
      link: '/dashboard/billing',
      data: { amount: input.amount, balance: input.balance, workspaceId: input.workspaceId },
    });
    result.notified += 1;
    const params = { amount: count(input.amount), balance: count(input.balance), workspace: person.workspace, reason, url: `${env.WEB_APP_URL}/dashboard${added ? '' : '/billing'}` };
    try {
      await sendMail(person.email, added ? tokensAddedMail(params) : tokensRemovedMail(params));
      result.emailed.push(person.email);
    } catch (error) {
      result.mailError = error instanceof Error ? error.message : 'The email could not be sent.';
      logger.warn({ err: error, userId: person.id, workspaceId: input.workspaceId }, 'token change email failed');
    }
  }
  return result;
}
