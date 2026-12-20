/**
 * Accessories in a script or a look: which ones a text names, and the words the film engine gets for them.
 * Pure (no database), so the script loop, the generation and the tests share one reading.
 *
 *   @Lamborghini Urus in matte black    named with @, in one of its finishes
 *   a red Lamborghini Urus              a make and model (or one of their own) counts without the @; plain
 *                                       words ("a grand piano") only with it, so a script keeps its own piano
 */
import { SHOT_DESCRIPTION, type Accessory } from './types.js';

const letter = /[\p{L}\p{N}]/u;

/** Where the item's name stands as whole words in `text`, or -1. */
function placeOf(lower: string, item: Pick<Accessory, 'name' | 'mine'>): number {
  const needle = item.name.toLowerCase();
  const alone = /\s/.test(needle) && (item.mine || /\s[A-Z0-9]/.test(item.name));
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
    const before = lower[at - 1];
    const after = lower[at + needle.length];
    const closed = after === undefined || !letter.test(after);
    if (closed && (before === '@' || (alone && (before === undefined || !letter.test(before))))) return at;
  }
  return -1;
}

/** The description in another finish ("yellow paint" → "matte black paint"). */
export function inFinish(item: Pick<Accessory, 'description' | 'finishes'>, finish: string | null): string {
  const usual = item.finishes[0];
  if (!finish || !usual || finish.toLowerCase() === usual.toLowerCase()) return item.description;
  if (item.description.includes(usual)) return item.description.replaceAll(usual, finish);
  // "racing red" is written "red paint" in the description: one plain colour, swapped once.
  const colour = usual.split(' ').at(-1)!;
  if (!/ (?:and|over|with) /.test(usual) && new RegExp(`\\b${colour}\\b`).test(item.description)) return item.description.replace(new RegExp(`\\b${colour}\\b`), finish);
  return `in ${finish}: ${item.description}`;
}

const COLOUR = /\b((?:matte|satin|glossy|metallic|pearl|candy|dark|light|deep|bright|all)[ -])?(black|white|silver|gold|grey|gray|red|burgundy|maroon|orange|yellow|green|blue|navy|purple|pink|brown|bronze|cream|beige|turquoise)\s+@?$/;

/** The colour the script gives it: "… in matte black" after the name (one of its finishes), or "a purple …" before it. */
function finishOf(text: string, at: number, end: number, item: Accessory): string | null {
  const before = COLOUR.exec(text.slice(Math.max(0, at - 30), at).toLowerCase());
  if (before) return `${before[1] ?? ''}${before[2]}`.replace('-', ' ');
  const rest = text.slice(end, end + 60).toLowerCase();
  const found = [...item.finishes].sort((a, b) => b.length - a.length).find((finish) => new RegExp(`^,?\\s+(?:in|,)?\\s*(?:a |the )?${finish.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(rest));
  return found ?? null;
}

export interface UsedAccessory {
  item: Accessory;
  /** In the finish the text asks for, short enough for a shot. */
  description: string;
}

/** Every accessory a text names, longest names first (so "Rolex Day-Date" is never read as something shorter), without repeats. */
export function accessoriesIn(text: string, items: readonly Accessory[]): UsedAccessory[] {
  if (!text.trim()) return [];
  let lower = text.toLowerCase();
  const out: (UsedAccessory & { at: number })[] = [];
  const names = new Set<string>();
  // The user's own come first: theirs replaces a built-in one with the same name.
  for (const item of [...items].sort((a, b) => b.name.length - a.name.length || Number(b.mine) - Number(a.mine))) {
    if (names.has(item.name.toLowerCase())) continue;
    const at = placeOf(lower, item);
    if (at < 0) continue;
    names.add(item.name.toLowerCase());
    const end = at + item.name.length;
    out.push({ item, at, description: inFinish(item, finishOf(text, at, end, item)).slice(0, SHOT_DESCRIPTION) });
    lower = lower.slice(0, at) + '\u0000'.repeat(item.name.length) + lower.slice(end);
  }
  return out.sort((a, b) => a.at - b.at).map(({ item, description }) => ({ item, description }));
}

/** A wardrobe text with each named piece described, so the engine dresses them in exactly that (skipped when already spelled out). */
export function spellOut(wardrobe: string, items: readonly Accessory[]): string {
  const used = accessoriesIn(wardrobe, items).filter(({ item }) => !wardrobe.includes(item.description.slice(0, 24)));
  const details = used.map(({ item, description }) => `${item.name}: ${description}`).join('; ');
  return details ? `${wardrobe.replace(/[.;\s]+$/, '')}. ${details}` : wardrobe;
}

/**
 * What the cast wears once the scene's own wardrobe field calls accessories with @: a full outfit replaces the
 * usual look of a person alone in the shot; anything else is worn with it. `changed`: the usual outfit's photo
 * no longer shows what they wear.
 */
export function dressed(usual: string | undefined, sceneWardrobe: string | null | undefined, items: readonly Accessory[], alone: boolean): { wardrobe: string | undefined; changed: boolean } {
  const called = accessoriesIn(sceneWardrobe ?? '', items).filter(({ item }) => (sceneWardrobe ?? '').toLowerCase().includes(`@${item.name.toLowerCase()}`));
  const plain = usual ? spellOut(usual, items) : undefined;
  if (!called.length) return { wardrobe: plain, changed: false };
  const outfit = called.some(({ item }) => item.tab === 'OUTFITS' || item.tab === 'TRADITIONAL');
  // "Ada: @Grand agbada; Tolu: Look 2" keeps who wears what.
  const here = (sceneWardrobe ?? '').split(';').map((part) => part.trim()).filter((part) => part.includes('@')).join('; ');
  const spelled = spellOut(here, items);
  if (outfit && alone) return { wardrobe: spelled, changed: true };
  return { wardrobe: plain ? `${plain.replace(/[.;\s]+$/, '')}; in this scene${outfit ? ' instead' : ' also'}: ${spelled}` : spelled, changed: outfit };
}
