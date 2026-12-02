/**
 * Exchange IDs (table user_exchange_ids, mig 057): every user's own receiving ID, like an account
 * number for hand-overs. They give it to someone who wants to send them a project (a copy or the
 * ownership) or a character; the sender types it, sees the name it belongs to, and sends an offer
 * the recipient accepts or declines. Nothing ever moves without the recipient accepting.
 *
 *   - XID-XXXX-XXXX-XXXX: 12 symbols from a 32-letter alphabet without look-alikes (60 random
 *     bits), so IDs can't be guessed or walked through.
 *   - Rotate any time: a new ID at once, the old one stops working (stop unwanted offers).
 *   - Internal user ids are never shown or typed.
 */
import { randomBytes } from 'node:crypto';
import type { AuthContext } from '../middleware/authenticate.js';
import { readUrl } from '../services/storage.service.js';
import { sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';

const PREFIX = 'XID';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LENGTH = 12;

function newBody(): string {
  let body = '';
  for (const byte of randomBytes(LENGTH)) body += ALPHABET[byte % 32];
  return body;
}
const display = (body: string): string => `${PREFIX}-${body.match(/.{1,4}/g)!.join('-')}`;
/** However it was pasted: any case, spaces, dashes, with or without the prefix. */
export function normalizeExchangeId(input: string): string {
  const clean = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.startsWith(PREFIX) && clean.length === LENGTH + PREFIX.length ? clean.slice(PREFIX.length) : clean;
}

interface Row {
  userId: string;
  code: string;
  rotations: number;
  rotatedAt: Date | null;
  createdAt: Date;
}

const view = (row: Row) => ({ id: display(row.code), rotations: row.rotations, rotatedAt: row.rotatedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString() });
export type ExchangeIdView = ReturnType<typeof view>;

/** The user's exchange ID (made on first use). */
export async function myExchangeId(auth: AuthContext): Promise<ExchangeIdView> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [row] = await sql<Row[]>`
      INSERT INTO user_exchange_ids (user_id, code) VALUES (${auth.userId}, ${newBody()})
      ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
      RETURNING *`.catch((error: unknown) => {
      // A code collision (one in 2^60): try another.
      if ((error as { code?: string }).code === '23505') return [] as Row[];
      throw error;
    });
    if (row) return view(row);
  }
  throw AppError.conflict('Could not make your exchange ID. Try again.');
}

/** A brand-new ID; the old one stops working at once. */
export async function rotateExchangeId(auth: AuthContext): Promise<ExchangeIdView> {
  await myExchangeId(auth);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [row] = await sql<Row[]>`
      UPDATE user_exchange_ids SET code = ${newBody()}, rotations = rotations + 1, rotated_at = now() WHERE user_id = ${auth.userId} RETURNING *`.catch((error: unknown) => {
      if ((error as { code?: string }).code === '23505') return [] as Row[];
      throw error;
    });
    if (row) {
      logger.info({ userId: auth.userId }, 'exchange ID rotated');
      return view(row);
    }
  }
  throw AppError.conflict('Could not rotate your exchange ID. Try again.');
}

export interface ExchangeRecipient {
  userId: string;
  name: string;
  avatarUrl: string | null;
}

/** Who an exchange ID belongs to (refuses unknown IDs, yourself, deleted and suspended accounts). */
export async function resolveExchangeId(auth: AuthContext, input: string): Promise<ExchangeRecipient> {
  const body = normalizeExchangeId(input);
  if (body.length !== LENGTH) throw AppError.badRequest(`An exchange ID looks like ${PREFIX}-XXXX-XXXX-XXXX. Ask the person for theirs (Profile → Exchange ID).`);
  const [row] = await sql<{ userId: string; displayName: string; avatarKey: string | null; deletedAt: Date | null; suspendedAt: Date | null }[]>`
    SELECT x.user_id, u.display_name, u.avatar_key, u.deleted_at, u.suspended_at
    FROM user_exchange_ids x JOIN users u ON u.id = x.user_id WHERE x.code = ${body}`;
  if (!row || row.deletedAt) throw AppError.badRequest('No one has this exchange ID. It may have been rotated: ask the person for their current one.');
  if (row.userId === auth.userId) throw AppError.badRequest('That is your own exchange ID. Enter the ID of the person you are sending to.');
  if (row.suspendedAt) throw AppError.badRequest('This account cannot receive projects right now.');
  return { userId: row.userId, name: row.displayName, avatarUrl: row.avatarKey ? await readUrl(row.avatarKey).catch(() => null) : null };
}
