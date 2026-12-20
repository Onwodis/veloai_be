/**
 * Venue, look and costume ideas for a scene: the pure side (no database, no AI; ideas.ts does both).
 *
 *   SceneSetting   what the artist's picks add to one scene without touching the venue itself:
 *                  touch   what the crew changed in the place for this scene ("rain on the tiles, candles on
 *                          the steps"). The venue's own description never changes, so it stays the same place
 *                  light   the real light of the scene ("one kerosene lamp on the table, blue dusk outside")
 *   SceneIdeas     what was offered for the scene, the first of each kind being the pick of the director
 *   cleanIdeas     the AI's answer made safe: real venues and people only, short texts, no repeats
 *   holdTogether   scenes that run on in the same place get the same first pick: continuity by rule
 *   momentOf       the scenes that run on with this one: a pick can be given to all of them
 *   wear           a person's look written into a scene's wardrobe ("Name: Look")
 */
import { randomUUID } from 'node:crypto';
import { LOOK_IDS, type Look } from '../studio/cinema.js';
import type { Costume } from './cast.js';

export interface SceneSetting {
  touch?: string;
  light?: string;
}
export interface VenueIdea {
  id: string;
  /** A venue of the video; null: a new one, made when it is picked. */
  venueId: string | null;
  name: string;
  description: string;
  touch: string;
  /** How it answers the words and the story. */
  why: string;
  /** The one thing in the frame that stops a viewer. */
  hook: string;
}
export interface LookIdea {
  id: string;
  name: string;
  timeOfDay: string;
  light: string;
  grade: Look | null;
  why: string;
  hook: string;
}
export interface CostumeIdea extends Omit<Costume, 'id' | 'photoAssetId'> {
  id: string;
  characterId: string;
  /** One of the looks they already have (name says which); false: a new look, added to them when picked. */
  owned: boolean;
  why: string;
  hook: string;
}
export interface SceneIdeas {
  at: string;
  /** The scene as it read then: rewritten since, the ideas are for another scene. */
  about: string;
  venues: VenueIdea[];
  looks: LookIdea[];
  costumes: CostumeIdea[];
}

export const PER_KIND = 3;
export const TOUCH_MAX = 110;
export const LIGHT_MAX = 110;

const line = (text: string | null | undefined, max: number): string => {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  // Never half a word: the film engine reads it as it stands.
  return cut.slice(0, Math.max(max * 0.6, cut.lastIndexOf(' '))).replace(/[\s,;:]+$/, '');
};
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/* ------------------------------------------------------------------ the scene's own setting */

export const settingWords = (setting: SceneSetting | null | undefined): string =>
  [setting?.touch ? `in this scene: ${setting.touch}` : '', setting?.light ? `light: ${setting.light}` : ''].filter(Boolean).join('; ');

/** The venue as the film engine reads it: the place first, never cut so short that this scene's own changes are lost. */
export function venueWords(name: string, hour: string | undefined, description: string, setting: SceneSetting | null | undefined, max = 320): string {
  const head = `${name}${hour ? `, ${hour}` : ''}`;
  const own = settingWords(setting);
  const room = max - head.length - (own ? own.length + 2 : 0) - 2;
  const place = room > 20 ? line(description, room) : '';
  return `${head}${place ? `: ${place.replace(/\.$/, '')}` : ''}${own ? `${place ? '. ' : ': '}${own}` : ''}`.slice(0, max);
}

/* ------------------------------------------------------------------ which scenes belong together */

export interface IdeaScene {
  id: string;
  description: string;
  location: string | null;
  timeOfDay: string | null;
  venueId?: string | null;
  characterIds: readonly string[];
  costume: string | null;
  shotApprovedAt?: Date | null;
}

const placeWords = (text: string): Set<string> => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
const overlap = (a: string, b: string): number => {
  const [one, two] = [placeWords(a), placeWords(b)];
  const small = Math.min(one.size, two.size);
  return small ? [...one].filter((word) => two.has(word)).length / small : 0;
};
/** Two scenes in one place: the same venue, or (when one has none) places written in mostly the same words. */
export const inSamePlace = (a: Pick<IdeaScene, 'venueId' | 'location'>, b: Pick<IdeaScene, 'venueId' | 'location'>): boolean =>
  a.venueId && b.venueId ? a.venueId === b.venueId : overlap(a.location ?? '', b.location ?? '') >= 0.67;

/** The other scenes that run on with this one, in the same place (locked ones are never changed). In order. */
export function momentOf<T extends IdeaScene>(scenes: readonly T[], index: number): T[] {
  const scene = scenes[index];
  if (!scene) return [];
  const out: T[] = [];
  for (let at = index - 1; at >= 0 && inSamePlace(scenes[at]!, scene); at -= 1) out.unshift(scenes[at]!);
  for (let at = index + 1; at < scenes.length && inSamePlace(scenes[at]!, scene); at += 1) out.push(scenes[at]!);
  return out.filter((item) => !item.shotApprovedAt);
}

/** The scene was rewritten since the ideas were made (a few corrected words are not a new scene). */
export const staleIdeas = (ideas: Pick<SceneIdeas, 'about'>, scene: Pick<IdeaScene, 'description'>): boolean => ideas.about.trim() !== '' && overlap(ideas.about, scene.description) < 0.5;

/* ------------------------------------------------------------------ the AI's answer, made safe */

export interface RawIdeas {
  venues: { existing: number; name: string; description: string; touch: string; why: string; hook: string }[];
  looks: { name: string; timeOfDay: string; light: string; grade: string; why: string; hook: string }[];
  costumes: { characterIndex: number; look: string; name: string; description: string; palette: string; accessories: string; footwear: string; why: string; hook: string }[];
}
export interface IdeaVenue {
  id: string;
  name: string;
  description: string;
}
export interface IdeaPerson {
  id: string;
  name: string;
  costumes: readonly Costume[];
}

const none = (text: string): string => (/^(?:none|n\/a|no)\b[.]?$/i.test(text.trim()) ? '' : text);

export function cleanIdeas(raw: RawIdeas, scene: IdeaScene, venues: readonly IdeaVenue[], people: readonly IdeaPerson[], at = new Date().toISOString()): SceneIdeas {
  const out: SceneIdeas = { at, about: line(scene.description, 400), venues: [], looks: [], costumes: [] };
  for (const item of raw.venues) {
    const name = line(item.name.replace(/[@\n]/g, ''), 80);
    const known = venues[item.existing] ?? venues.find((venue) => same(venue.name, name));
    const description = known ? known.description : line(item.description, 1200);
    const touch = line(none(item.touch), TOUCH_MAX);
    if (!known && (name.length < 2 || description.length < 12)) continue;
    // The same place twice is only a choice when the crew did something else to it.
    if (out.venues.some((venue) => same(venue.name, known?.name ?? name) && same(venue.touch, touch))) continue;
    out.venues.push({ id: randomUUID(), venueId: known?.id ?? null, name: known?.name ?? name, description, touch, why: line(item.why, 220), hook: line(item.hook, 180) });
  }
  for (const item of raw.looks) {
    const name = line(item.name, 60);
    const light = line(item.light, LIGHT_MAX);
    if (!name || !light || out.looks.some((look) => same(look.name, name))) continue;
    const grade = (LOOK_IDS as readonly string[]).includes(item.grade) && item.grade !== 'natural' ? (item.grade as Look) : null;
    out.looks.push({ id: randomUUID(), name, timeOfDay: line(item.timeOfDay, 24), light, grade, why: line(item.why, 220), hook: line(item.hook, 180) });
  }
  for (const item of raw.costumes) {
    const person = people[item.characterIndex];
    if (!person || !scene.characterIds.includes(person.id)) continue;
    const own = person.costumes.find((look) => same(look.name, item.look) || same(look.name, item.name));
    // (";", ":" and "@" have a meaning in the wardrobe text.)
    const name = own?.name ?? line(item.name.replace(/[;:@\n]/g, ' '), 60);
    const description = own?.description ?? line(item.description, 800);
    const mine = out.costumes.filter((costume) => costume.characterId === person.id);
    if (name.length < 2 || description.length < 3 || mine.length >= PER_KIND || mine.some((costume) => same(costume.name, name))) continue;
    const details = own ? { palette: own.palette, accessories: own.accessories, footwear: own.footwear } : { palette: line(none(item.palette), 120), accessories: line(none(item.accessories), 300), footwear: line(none(item.footwear), 120) };
    out.costumes.push({
      id: randomUUID(),
      characterId: person.id,
      owned: Boolean(own),
      name,
      description,
      ...Object.fromEntries(Object.entries(details).filter(([, value]) => value)),
      why: line(item.why, 220),
      hook: line(item.hook, 180),
    });
  }
  out.venues = out.venues.slice(0, PER_KIND);
  out.looks = out.looks.slice(0, PER_KIND);
  return out;
}

/** The lead first, then this list without it. */
function led<T extends { id: string }>(lead: T | undefined, list: readonly T[], equal: (a: T, b: T) => boolean, max: number): T[] {
  if (!lead) return [...list];
  const own = list.find((item) => equal(item, lead));
  return [{ ...lead, id: own?.id ?? randomUUID() }, ...list.filter((item) => item !== own)].slice(0, max);
}

/**
 * Scenes that run on in one place are one moment: the same room, the same light, the same clothes. The first
 * pick of every later one is the first pick of the scene before it, whatever was answered.
 */
export function holdTogether(scenes: readonly IdeaScene[], ideas: Map<string, SceneIdeas>): void {
  for (let index = 1; index < scenes.length; index += 1) {
    const scene = scenes[index]!;
    const last = scenes[index - 1]!;
    const before = ideas.get(last.id);
    const mine = ideas.get(scene.id);
    if (!before || !mine || !inSamePlace(last, scene)) continue;
    mine.venues = led(before.venues[0], mine.venues, (a, b) => same(a.name, b.name) && same(a.touch, b.touch), PER_KIND);
    // Night falls between two shots of one place: then the light is the scene's own.
    if (same(last.timeOfDay ?? '', scene.timeOfDay ?? '')) mine.looks = led(before.looks[0], mine.looks, (a, b) => same(a.name, b.name), PER_KIND);
    const costumes: CostumeIdea[] = [];
    for (const id of scene.characterIds) {
      const list = mine.costumes.filter((costume) => costume.characterId === id);
      costumes.push(...led(before.costumes.find((costume) => costume.characterId === id), list, (a, b) => same(a.name, b.name), PER_KIND));
    }
    mine.costumes = costumes;
  }
}

/* ------------------------------------------------------------------ wardrobe */

/** The wardrobe text with this person in this look. Their earlier pick goes; pieces called with @ and everybody else stay. */
export function wear(costume: string | null | undefined, person: Pick<IdeaPerson, 'name' | 'costumes'>, look: string, alone: boolean): string {
  const own = `${person.name.toLowerCase()}:`;
  const names = person.costumes.map((item) => item.name.toLowerCase());
  const kept = (costume ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => {
      const text = part.toLowerCase();
      if (text.includes('@')) return true;
      if (text.startsWith(own) || names.includes(text)) return false;
      // Alone in the shot, words without a name described the clothes this look replaces.
      return !alone || /^[\p{L}][^:]{0,40}:\s/u.test(part);
    });
  return [`${person.name}: ${look}`, ...kept].join('; ').slice(0, 500).replace(/[;\s]+$/, '');
}

/** What each person really wears here, in words: the picked looks spelled out (a name alone tells a reader nothing). */
export function wornWords(scene: Pick<IdeaScene, 'costume' | 'characterIds'>, people: readonly IdeaPerson[]): string {
  const text = (scene.costume ?? '').toLowerCase();
  return people
    .filter((person) => scene.characterIds.includes(person.id))
    .flatMap((person) => {
      const look = [...person.costumes].sort((a, b) => b.name.length - a.name.length).find((item) => text.includes(`${person.name}: ${item.name}`.toLowerCase()));
      return look ? [`${person.name} wears ${line([look.description, look.palette, look.footwear, look.accessories].filter(Boolean).join(', '), 260)}`] : [];
    })
    .join('; ');
}

/** Did somebody pick a look for a person in this scene? */
export const hasPickedLook = (scene: Pick<IdeaScene, 'costume' | 'characterIds'>, people: readonly IdeaPerson[]): boolean => wornWords(scene, people) !== '';
