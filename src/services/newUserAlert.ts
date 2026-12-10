/**
 * Tells every super admin when a new account is created (after its email code was confirmed).
 * Best effort: a mail problem never affects the sign-up. Super admins switch it on / off in
 * Admin › Mail (platform_settings "new-user-alert"; on unless switched off).
 */
import { z } from 'zod';
import { prisma } from '../config/database.js';
import { json, sql } from '../studio/sql.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { sendMail } from './mail/mail.service.js';
import { newUserMail } from './mail/templates.js';

export const newUserAlertSchema = z.strictObject({ enabled: z.boolean() });
export type NewUserAlertSettings = z.infer<typeof newUserAlertSchema>;

export async function getNewUserAlert(): Promise<NewUserAlertSettings & { updatedAt: string | null; updatedBy: string | null }> {
  const [row] = await sql<{ value: unknown; updatedAt: Date | null; updatedBy: string | null }[]>`
    SELECT s.value, s.updated_at, u.display_name AS updated_by FROM platform_settings s LEFT JOIN users u ON u.id = s.updated_by_id WHERE s.key = 'new-user-alert'`.catch(() => []);
  const parsed = newUserAlertSchema.safeParse(row?.value);
  return { enabled: parsed.success ? parsed.data.enabled : true, updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null, updatedBy: row?.updatedBy ?? null };
}

export async function saveNewUserAlert(input: NewUserAlertSettings, actorId: string): Promise<Awaited<ReturnType<typeof getNewUserAlert>>> {
  const value = newUserAlertSchema.parse(input);
  await sql`
    INSERT INTO platform_settings (key, value, updated_by_id, updated_at) VALUES ('new-user-alert', ${json(value)}, ${actorId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`;
  logger.info({ actorId, enabled: value.enabled }, 'new-user alert switched');
  return getNewUserAlert();
}

/** A sample of the sign-up email to one address (the switch's "Send me a sample"). */
export async function sendNewUserSample(to: string): Promise<void> {
  const total = await prisma.user.count();
  await sendMail(to, newUserMail({ name: 'Ada Sample', email: 'ada@example.com', role: 'CREATOR', total, url: `${env.WEB_APP_URL}/dashboard/admin/users` }));
}

export async function notifyNewUser(user: { id: string; name: string; email: string; role: string }): Promise<void> {
  try {
    if (!(await getNewUserAlert()).enabled) return;
    const [admins, total] = await Promise.all([prisma.user.findMany({ where: { role: 'SUPER_ADMIN' }, select: { email: true } }), prisma.user.count()]);
    const mail = newUserMail({ name: user.name, email: user.email, role: user.role, total, url: `${env.WEB_APP_URL}/dashboard/admin/users/${user.id}` });
    await Promise.all(admins.map((admin) => sendMail(admin.email, mail).catch((error: unknown) => logger.warn({ err: error }, 'new-user email to a super admin failed'))));
  } catch (error) {
    logger.warn({ err: error, userId: user.id }, 'new-user alert not sent');
  }
}