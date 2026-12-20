/**
 * The accessories store: the built-in catalogue (catalog.ts) and what each user creates (mig 078, only
 * theirs). Scripts and looks name them (use.ts); nothing here costs tokens.
 */
import { z } from 'zod';
import type { AuthContext } from '../middleware/authenticate.js';
import { parse } from '../studio/director.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { CATALOG } from './catalog.js';
import { ACCESSORY_TABS, ACCESSORY_TAB_IDS, DESCRIPTION_MAX, MAX_MINE, NAME_MAX, type Accessory, type AccessoryTab } from './types.js';

interface Row {
  id: string;
  ownerId: string;
  tab: AccessoryTab;
  name: string;
  description: string;
  finishes: string[];
  fit: Accessory['fit'];
}

const present = (row: Row): Accessory => ({ id: row.id, tab: row.tab, name: row.name, description: row.description, finishes: row.finishes, fit: row.fit, mine: true });

/** A user's own accessories, newest first. Empty until migration 078 has run. */
export async function mine(userId: string | null | undefined): Promise<Accessory[]> {
  if (!userId) return [];
  const rows = await sql<Row[]>`SELECT * FROM accessories WHERE owner_id = ${userId} ORDER BY created_at DESC LIMIT ${MAX_MINE}`.catch((error: unknown) => {
    logger.warn({ err: error }, 'own accessories not loaded');
    return [] as Row[];
  });
  return rows.map(present);
}

/** Everything a user's scripts can name: their own first, then the catalogue. */
export const store = async (userId: string | null | undefined): Promise<Accessory[]> => [...(await mine(userId)), ...CATALOG];

export async function list(auth: AuthContext) {
  return {
    tabs: ACCESSORY_TAB_IDS.map((id) => ({ id, label: ACCESSORY_TABS[id].label, one: ACCESSORY_TABS[id].one, slot: ACCESSORY_TABS[id].slot, hint: ACCESSORY_TABS[id].hint, example: ACCESSORY_TABS[id].example })),
    items: await store(auth.userId),
  };
}

export const accessorySchema = z.strictObject({
  tab: z.enum(ACCESSORY_TAB_IDS),
  // (The name is written after @ in scripts: no @ and no line breaks in it.)
  name: z.string().trim().min(2).max(NAME_MAX).regex(/^[^@\n;|]+$/, 'A name cannot contain @, ; or |.'),
  description: z.string().trim().min(12, 'Say how it looks: shape, material, colour.').max(DESCRIPTION_MAX),
  finishes: z.array(z.string().trim().min(2).max(40)).max(10).default([]),
  fit: z.enum(['women', 'men', 'any']).default('any'),
});
export type AccessoryInput = z.infer<typeof accessorySchema>;

async function assertFree(userId: string, name: string, except?: string): Promise<void> {
  const [taken] = await sql<{ id: string }[]>`SELECT id FROM accessories WHERE owner_id = ${userId} AND lower(name) = lower(${name}) AND id <> ${except ?? '00000000-0000-0000-0000-000000000000'}`;
  if (taken) throw AppError.badRequest(`You already have “${name}”: scripts call it by name, so give this one another.`);
}

export async function create(auth: AuthContext, input: AccessoryInput): Promise<Accessory> {
  const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM accessories WHERE owner_id = ${auth.userId}`;
  if (count >= MAX_MINE) throw AppError.badRequest(`You can keep ${MAX_MINE} accessories of your own: delete one first.`);
  await assertFree(auth.userId, input.name);
  const [row] = await sql<Row[]>`
    INSERT INTO accessories (owner_id, tab, name, description, finishes, fit)
    VALUES (${auth.userId}, ${input.tab}, ${input.name}, ${input.description}, ${json(input.finishes)}, ${input.fit}) RETURNING *`;
  return present(row!);
}

export async function update(auth: AuthContext, id: string, input: AccessoryInput): Promise<Accessory> {
  await assertFree(auth.userId, input.name, id);
  const [row] = await sql<Row[]>`
    UPDATE accessories SET tab = ${input.tab}, name = ${input.name}, description = ${input.description}, finishes = ${json(input.finishes)}, fit = ${input.fit}, updated_at = now()
    WHERE id = ${id} AND owner_id = ${auth.userId} RETURNING *`;
  if (!row) throw AppError.notFound('Accessory');
  return present(row);
}

export async function remove(auth: AuthContext, id: string): Promise<void> {
  const rows = await sql`DELETE FROM accessories WHERE id = ${id} AND owner_id = ${auth.userId} RETURNING id`;
  if (!rows.length) throw AppError.notFound('Accessory');
}

const IdeaSchema = z.object({
  name: z.string().describe('2-5 words people would call it by in a script. No @.'),
  description: z.string().describe('How it looks, for an image model: shape, material, main colour, the two or three details that make it recognisable. One line, at most 160 characters, no praise words.'),
  finishes: z.array(z.string()).max(6).describe('Other colours or finishes it could come in; the first is the one in the description. Empty when it only comes one way.'),
  fit: z.enum(['women', 'men', 'any']),
});

/** "A gold Lambo with spider rims" → a name and a description the film engine draws the same every time. */
export async function describe(tab: AccessoryTab, idea: string): Promise<AccessoryInput> {
  try {
    const { data } = await parse(
      'music-video',
      IdeaSchema,
      'You are the prop master and stylist of a high-end music-video crew. You write one object or garment down so precisely that an image model draws the same thing in every shot. Real, physically possible things only; no readable text or logos.',
      [{ type: 'text', text: `Category: ${ACCESSORY_TABS[tab].label} (for example: ${ACCESSORY_TABS[tab].example}).\nThe artist's idea: ${idea}` }],
      { effort: 'low' },
    );
    return {
      tab,
      name: data.name.replace(/[@\n;|]/g, '').trim().slice(0, NAME_MAX),
      description: data.description.trim().slice(0, DESCRIPTION_MAX),
      finishes: data.finishes.map((item) => item.trim().slice(0, 40)).filter((item) => item.length >= 2),
      fit: data.fit,
    };
  } catch (error) {
    logger.warn({ err: error }, 'accessory not described');
    throw new AppError(503, 'INTERNAL_ERROR', 'The stylist is not available right now. Describe it in your own words, or try again in a minute.');
  }
}
