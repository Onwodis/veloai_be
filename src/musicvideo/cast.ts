/**
 * Who is in a scene, as the image/video models need it: reference images
 * (photos + frames from the character's videos, lead first) and one written
 * description per character with the costume they wear in that scene.
 *
 * Wardrobe is locked per person for the whole video: each person wears their character's outfit
 * (the one the scene names, else their first), or, without one, the costume of the first scene they
 * appear in; only a scene whose script changes clothes on purpose wears its own. Every person (the
 * supporting cast and dancers too) carries fixed physical traits written out, so a face the reference
 * photos hold loosely is still anchored in words.
 * Used by studio/service.ts → generate() for MUSIC_VIDEO projects.
 */
import { sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { captureFor, lineMatch, type CharacterCapture } from './capturePlan.js';
import { absentCast, impliedCast } from './impliedCast.js';
import { bodyLine, movementLine, vibeAt, type CharacterVibe } from './vibe.js';
import { isIdentityKey, type CharacterIdentity } from './identityKeys.js';

export interface CharacterAttributes {
  gender?: string;
  ageRange?: string;
  heightCm?: number;
  build?: string;
  skinTone?: string;
  hairStyle?: string;
  hairColor?: string;
  hairLength?: string;
  bald?: boolean;
  facialHair?: string;
  eyes?: string;
  marks?: string;
  /** 0-5: how glamorous / alluring the styling is (always tasteful, never explicit). */
  glamLevel?: number;
  persona?: string;
  signatureMoves?: string;
  accessories?: string;
  notes?: string;
}

export interface Costume {
  id: string;
  name: string;
  description: string;
  palette?: string;
  accessories?: string;
  footwear?: string;
  /** A photo of the outfit (a project PHOTO asset): the first frame dresses them exactly like it. */
  photoAssetId?: string;
}

export interface CharacterRow {
  id: string;
  projectId: string;
  position: number;
  role: 'LEAD' | 'CO_LEAD' | 'SECOND_LEAD' | 'VIXEN' | 'SUPPORTING' | 'DANCER' | 'EXTRA';
  name: string;
  isArtist: boolean;
  attributes: CharacterAttributes;
  costumes: Costume[];
  mediaAssetIds: string[];
  referenceKeys: string[];
  profile: string | null;
  prompt: string | null;
  /** How they sing / express themselves, studied from their videos (mig 019). */
  performance?: string | null;
  /** Peak-expression stills from their videos (never identity references). */
  expressionKeys?: string[];
  /** Their approved vibe recording: how they move, their body (vibe.ts, mig 071). */
  vibe?: CharacterVibe | null;
  /** Their approved face photos (identityCapture.ts, mig 082): first in referenceKeys. */
  identity?: CharacterIdentity | null;
  castEngine: string | null;
  consentAt: Date | null;
  consentBy: string | null;
  consentIp: string | null;
  approvedAt: Date | null;
  /** This character is that user: their saved likeness drives the shots. */
  likenessUserId: string | null;
  /** Pasted from a shared character ID (mv_character_shares, mig 055). */
  sharedFrom?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SceneCast {
  referenceKeys: string[];
  /** Per-character photos in cast order (identity reference elements for the video model). */
  elements: { name: string; keys: string[]; expressions?: string[]; captured?: boolean }[];
  profile: string;
  /** What the cast wears in this scene (its own prompt line, so it is never trimmed off the profile). */
  wardrobe?: string | undefined;
  /** The wardrobe is each person's locked look for the whole video (it outranks the venue's costume). */
  wardrobeLocked?: boolean;
  /** Photos of those outfits (storage keys), given to the first frame as wardrobe-only references. */
  wardrobeKeys?: string[];
  /** How each singer sings, studied from their own videos (for lip-synced and sung shots). */
  singing?: string | undefined;
  /** Shots nobody sings in: how their own face shows feeling, from their real recordings. */
  expression?: string | undefined;
  /** How wide the singer's mouth opened on this shot's lines in their performance capture (0-1 of their widest). */
  articulation?: number | undefined;
  /** How the cast really move at this moment of the song (their vibe recordings). */
  movement?: string | undefined;
  /** The slice of one cast member's real vibe recording at this shot's song time (a motion reference). */
  motionRef?: { name: string; key: string; from: number; seconds: number } | undefined;
  style?: string | undefined;
  /** Cast members with no photos yet: nothing would hold their face from shot to shot. */
  missing?: string[];
}

export const ROLE_LABEL: Record<CharacterRow['role'], string> = {
  LEAD: 'lead artist',
  CO_LEAD: 'co-lead artist',
  SECOND_LEAD: 'second lead',
  VIXEN: 'video vixen',
  SUPPORTING: 'supporting role',
  DANCER: 'dancer',
  EXTRA: 'extra',
};

/** The model accepts up to 5 reference images per keyframe; share them across the cast. */
const MAX_REFERENCES = 5;

/** The script changes the clothes on purpose: the scene keeps its own wardrobe. */
export const WARDROBE_CHANGE = /(chang(?:e|es|ed|ing) (?:into|clothes|outfits?|costumes?)|new (?:outfit|look|clothes)|different (?:outfit|clothes|costume)|wardrobe change|costume change|now wear(?:s|ing))/i;

/** A character's outfit, as the prompt says it. */
const costumeText = (costume: Costume): string =>
  [costume.description.trim().replace(/\.$/, ''), costume.palette ? `in ${costume.palette}` : '', costume.accessories ? `with ${costume.accessories}` : '', costume.footwear ? `and ${costume.footwear}` : ''].filter(Boolean).join(', ');

/** The physical traits that never change, written out (anchors every person, the supporting cast included). */
function traitsOf(attributes: CharacterAttributes | null | undefined): string {
  if (!attributes) return '';
  const hair = attributes.bald ? 'bald' : [attributes.hairLength, attributes.hairColor, attributes.hairStyle].filter(Boolean).join(' ');
  return [
    attributes.gender,
    attributes.ageRange ? `age ${attributes.ageRange}` : '',
    attributes.skinTone ? `${attributes.skinTone} skin` : '',
    hair ? `${hair} hair` : '',
    attributes.facialHair,
    attributes.eyes ? `${attributes.eyes} eyes` : '',
    attributes.build ? `${attributes.build} build` : '',
    attributes.heightCm ? `${attributes.heightCm} cm tall` : '',
    attributes.marks,
  ]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(', ');
}

/**
 * Scenes about to be filmed with nobody ticked, whose own words put a cast member (or the artist)
 * in the shot, get that cast, saved on the scene so the storyboard shows it. Without this they
 * are filmed with no identity references and the model invents a stranger. Returns the scene
 * numbers it cast. With save false (a price check) the cast is only applied in memory.
 */
export async function fillImpliedCast(projectId: string, scenes: Pick<SceneRow, 'id' | 'position' | 'characterIds' | 'prompt' | 'description' | 'lipSync' | 'mode'>[], save = true): Promise<number[]> {
  const open = scenes.filter((scene) => !(scene.characterIds ?? []).length);
  if (open.length === 0) return [];
  const characters = await sql<{ id: string; name: string; isArtist: boolean }[]>`SELECT id, name, is_artist FROM mv_characters WHERE project_id = ${projectId}`;
  if (characters.length === 0) return [];
  const cast: number[] = [];
  for (const scene of open) {
    const ids = impliedCast(scene, characters);
    if (!ids.length) continue;
    if (save) await sql`UPDATE studio_scenes SET character_ids = ${ids}::uuid[], updated_at = now() WHERE id = ${scene.id} AND project_id = ${projectId} AND cardinality(character_ids) = 0`;
    scene.characterIds = ids;
    cast.push(scene.position + 1);
  }
  return cast;
}

/**
 * Pure: what a studied performance says about the FACE showing feeling (eyes, brows, head, smile), without the
 * singing (mouth shapes, jaw, lips, teeth): what a story shot can use.
 */
export function feelingText(texts: readonly string[]): string {
  const parts = texts
    .flatMap((text) => text.replace(/On [“"][^”"]*[”"]:\s*/g, '').split(/(?<=[.;])\s+/))
    .map((part) => part.trim().replace(/[.;]$/, ''))
    .filter((part) => /\b(brows?|eyes?|eyelids?|forehead|head|chin|smiles?|smiling|frowns?|gaze|glances?|cheeks?|shoulders?|expressions?)\b/i.test(part) && !/\b(mouth|jaw|lips?|teeth|sings?|singing|vowels?|measured)\b/i.test(part));
  const out: string[] = [];
  for (const part of new Set(parts)) if ([...out, part].join('; ').length <= 200) out.push(part);
  return out.length ? `${out.join('; ')}.` : '';
}

/**
 * `sung`: the words heard under each scene. A lip-synced scene whose singer did a performance
 * capture starts from the capture's stills of those very lines (how THEIR face sings them) and
 * carries what their face does on each line.
 */
export async function sceneCasts(
  projectId: string,
  scenes: (Pick<SceneRow, 'id' | 'characterIds' | 'costume' | 'lipSync'> & Partial<Pick<SceneRow, 'description' | 'prompt'>>)[],
  sung?: (sceneId: string) => string,
  /** Where each scene sits on the mix, and the mix's file: a vibe recorded to this mix gives each scene its own slice. */
  timing?: { mixKey: string | null; at: (sceneId: string) => { start: number; seconds: number } | null },
): Promise<Map<string, SceneCast>> {
  const out = new Map<string, SceneCast>();
  const wanted = scenes.filter((scene) => (scene.characterIds ?? []).length > 0);
  if (wanted.length === 0) return out;
  const [characters, story] = await Promise.all([
    sql<CharacterRow[]>`SELECT * FROM mv_characters WHERE project_id = ${projectId}`,
    sql<Pick<SceneRow, 'id' | 'position' | 'characterIds' | 'costume' | 'description' | 'prompt'>[]>`
      SELECT id, position, character_ids, costume, description, prompt FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`,
  ]);
  const byId = new Map(characters.map((character) => [character.id, character]));
  const changesClothes = (scene: { description?: string | null; prompt?: string | null; costume?: string | null }): boolean => WARDROBE_CHANGE.test(`${scene.description ?? ''} ${scene.prompt ?? ''}`);
  /**
   * What a person wears in a scene, locked for the whole video: the character's outfit the scene names
   * (else their first outfit), or, with no outfit on file, the costume of the first scene they are in.
   */
  /** The outfit (from the character's costumes) a person wears in a scene: the one it names, else their first. */
  const outfitFor = (character: CharacterRow, scene: { costume?: string | null; description?: string | null }): Costume | undefined => {
    const words = `${scene.costume ?? ''} ${scene.description ?? ''}`.toLowerCase();
    const looks = [...(character.costumes ?? [])].sort((a, b) => b.name.length - a.name.length);
    // Picked for this scene ("Name: Look", the scene editor / the character tab), else a look named in its words.
    const picked = looks.find((costume) => words.includes(`${character.name}: ${costume.name}`.toLowerCase()));
    const named = picked ?? looks.find((costume) => costume.name.trim().length >= 3 && words.includes(costume.name.trim().toLowerCase()));
    return named ?? character.costumes?.[0];
  };
  // Costume photos, by asset id (only this project's ready photos).
  const costumeAssetIds = [...new Set(characters.flatMap((character) => (character.costumes ?? []).map((costume) => costume.photoAssetId).filter((id): id is string => Boolean(id))))];
  const costumeKeys = new Map(
    costumeAssetIds.length
      ? (await sql<{ id: string; key: string }[]>`SELECT id, key FROM studio_assets WHERE project_id = ${projectId} AND status = 'READY' AND id = ANY(${costumeAssetIds}::uuid[])`).map((row) => [row.id, row.key] as const)
      : [],
  );
  const lockedLook = (character: CharacterRow, scene: { id: string; costume?: string | null; description?: string | null }): string | null => {
    const outfit = outfitFor(character, scene);
    if (outfit?.description?.trim()) return costumeText(outfit);
    const first = story.find((item) => (item.characterIds ?? []).includes(character.id) && item.costume?.trim() && !changesClothes(item));
    return first?.costume?.trim() ? first.costume.trim() : null;
  };
  // References are the cast's REAL photos only. Frames this video generated are never fed back in as
  // references: each generation inherits the last one's rendering and drifts toward an "AI look"
  // (smooth, painted, doll-like faces with flat emotion). Consistency comes from the same real photos
  // every time, plus the identity text below.
  for (const scene of wanted) {
    // Whoever the scene's own words keep out ("without the artist", the night they were born) is left out,
    // even when ticked: a flashback to the artist's birth must not put the grown artist in it.
    const absent = absentCast(`${scene.prompt ?? ''}\n${scene.description ?? ''}`, characters.map((character) => ({ id: character.id, name: character.name, isArtist: character.isArtist })));
    const cast = scene.characterIds.filter((id) => !absent.has(id)).map((id) => byId.get(id)).filter((item): item is CharacterRow => Boolean(item));
    if (cast.length === 0) continue;
    // Their own way of singing, studied from their videos: the face moves like THEM, not a generic
    // singer. Its own field (the lip-sync and performance prompts carry it), so the profile stays
    // short enough that the identity lines below are never trimmed.
    // The lines this scene sings, as each captured singer sang them.
    const heard = sung ? sung(scene.id) : '';
    const captured = new Map(
      cast.map((character) => {
        const capture = (character as CharacterRow & { capture?: CharacterCapture | null }).capture;
        const found = heard && capture ? captureFor(capture, lineMatch(capture.lines, heard)) : { stills: [], notes: [] as string[] };
        // Mid-word stills belong to singing shots; a story shot only takes how the face felt on these words.
        return [character.id, scene.lipSync ? found : { stills: [], notes: found.notes }] as const;
      }),
    );
    // The face and expressions come FIRST from the performance capture (frames of their real face,
    // singing: real footage, never a generated frame): this scene's own lines, then their best capture
    // stills. The uploaded casting photos come after, for styling, hair and the angles the capture lacks.
    const faces = new Map(
      cast.map((character) => [
        character.id,
        [...new Set([...(captured.get(character.id)?.stills ?? []), ...(character.expressionKeys ?? []).filter((key) => key.includes('/capture/'))])],
      ]),
    );
    // Each person's share of the reference images: an even split, the spare slots going to whoever has
    // more real photos to give (so a supporting character is not held by a single image when room is left).
    const available = cast.map((character) => new Set([...(faces.get(character.id) ?? []), ...character.referenceKeys]).size);
    const shares = cast.map(() => Math.max(1, Math.floor(MAX_REFERENCES / cast.length)));
    for (let spare = MAX_REFERENCES - shares.reduce((sum, share) => sum + share, 0), round = 0; spare > 0 && round < MAX_REFERENCES; round += 1) {
      for (let i = 0; i < cast.length && spare > 0; i += 1) {
        if (available[i]! > shares[i]!) {
          shares[i]! += 1;
          spare -= 1;
        }
      }
    }
    // Each person's references, grouped by person in the order listed: capture face first, then photos.
    const referenceKeys = cast
      .flatMap((character, index) => {
        const face = faces.get(character.id) ?? [];
        const share = shares[index]!;
        // Their straight-on face photo (identityCapture.ts) leads: a sharp, real photo taken for exactly this.
        const lead = character.referenceKeys.slice(0, 1).filter(isIdentityKey);
        return [...new Set([...lead, ...face.slice(0, Math.max(1, Math.ceil(share / 2))), ...character.referenceKeys])].slice(0, share);
      })
      .slice(0, MAX_REFERENCES);
    // One singer on the shot: their measured mouth on these lines drives how much the lip sync moves the face.
    const measured = cast.length === 1 ? (captured.get(cast[0]!.id) as { articulation?: number } | undefined)?.articulation : undefined;
    const singing = cast
      .filter((character) => character.performance?.trim() || captured.get(character.id)?.notes.length)
      .map((character) => {
        const notes = captured.get(character.id)?.notes ?? [];
        const line = [character.performance?.trim().slice(0, 600), notes.length ? `On these lines: ${notes.slice(0, 3).join(' ')}`.slice(0, 500) : ''].filter(Boolean).join(' ');
        return `${cast.length > 1 ? `${character.name}: ` : ''}${line}`;
      })
      .join(' ');
    // Nobody sings here: the same studied face, as feeling (the notes about mouth shapes are left out).
    const expression = scene.lipSync
      ? ''
      : cast
          .map((character) => {
            const own = feelingText([...(captured.get(character.id)?.notes ?? []), character.performance ?? '']);
            return own ? `${cast.length > 1 ? `${character.name}: ` : ''}${own}` : '';
          })
          .filter(Boolean)
          .join(' ');
    const profile = cast
      .map((character, index) => {
        const description = (character.prompt || character.profile || '').trim();
        const traits = traitsOf(character.attributes);
        return `Person ${index + 1}, ${character.name} (${ROLE_LABEL[character.role]}${character.isArtist ? ', the artist' : ''}): ${description}${traits ? `${description ? ' ' : ''}Fixed traits in every scene: ${traits}.` : ''}`;
      })
      // Measured from their own full-length video: height and frame hold in every shot.
      .concat(cast.flatMap((character) => (character.vibe ? [bodyLine(character.name, character.vibe)].filter(Boolean) : [])))
      // Their face photos are who they are; captured faces show how that face moves.
      .concat(
        cast
          .filter((character) => character.identity?.stills.length)
          .map((character) => `${character.name}'s face photos (straight on, each side, waist up: real, unedited camera photos) are exactly who they are: face shape, features, skin, hairline, height, build and body proportions as in those photos, in every frame.`),
      )
      // Captured faces lead: their real face and expressions outrank the uploaded photos.
      .concat(
        cast
          .filter((character) => faces.get(character.id)?.length)
          .map((character) => `${character.name}'s face and expressions come first from their performance-capture stills (their real face, mid-song): match that face and the way it moves exactly; the other photos only add styling, hair and angles the capture does not show.`),
      )
      .concat(['Faces must match the reference photos exactly (same face shape, features, skin, marks, hairline); do not beautify or idealise.'])
      .concat([
        'The same person in every scene of this video: age, skin tone, hair length, colour and style, facial hair, height and body build never change between shots; only the wardrobe the scene asks for changes.',
      ])
      .concat(['A real human being photographed for real: living skin texture, real eyes with moisture and catchlights, genuine emotion in the face; never a cartoon, doll, mannequin, 3D model or painting of them.'])
      .concat(cast.length > 1 ? ['Reference photos are given in the same order as the people above; keep every person distinct and recognisable.'] : [])
      .concat(
        cast.some((character) => !character.isArtist && character.role !== 'EXTRA')
          ? ['Supporting cast, dancers and every other named person are held as strictly as the lead: each keeps their own face, hair, skin tone and build from their own reference photos in every scene; faces are never swapped, blended or reinvented between scenes.']
          : [],
      )
      .concat(['The clothes in the reference photos are not the costume: each person wears exactly the wardrobe written for this scene.'])
      .join('\n');
    // The video model's identity elements: each person's real photos (never a generated frame), plus
    // stills of their peak expressions from the videos the artist uploaded of them (real footage of the
    // same face mid-song: how THEIR brows, eyes and mouth move), used on the singing shots.
    const elements = cast
      .filter((character) => character.referenceKeys.length > 0 || faces.get(character.id)?.length)
      .map((character) => {
        const face = faces.get(character.id) ?? [];
        // Their straight-on face photo first when they took one (the frontal image), then the capture face, then the rest.
        const lead = character.referenceKeys.slice(0, 1).filter(isIdentityKey);
        const keys = [...new Set([...lead, ...face.slice(0, lead.length ? 1 : 2), ...character.referenceKeys])].slice(0, 4);
        // This scene's own captured lines first (the expression for exactly these words), then their best stills.
        const expressions = [...new Set([...face, ...(character.expressionKeys ?? [])])].slice(0, 3);
        return { name: character.name, keys, ...(face.length ? { captured: true } : {}), ...(expressions.length ? { expressions } : {}) };
      });
    const missing = cast.filter((character) => character.referenceKeys.length === 0 && !faces.get(character.id)?.length).map((character) => character.name);
    // How they move here, from their vibe recordings; the first one recorded to the current mix also
    // gives the shot the real footage of this moment (only movement is taken from it).
    const when = timing?.at(scene.id) ?? null;
    const moving = cast.filter((character) => character.vibe?.moves);
    const movement = moving.map((character) => movementLine(character.name, character.vibe!, when ? vibeAt(character.vibe!, when.start, when.seconds) : null, moving.length > 1)).join(' ');
    const mover = when && timing?.mixKey ? moving.find((character) => character.vibe!.songKey === timing.mixKey && vibeAt(character.vibe!, when.start, when.seconds)?.clip) : undefined;
    const clip = mover && when ? vibeAt(mover.vibe!, when.start, when.seconds)!.clip! : null;
    out.set(scene.id, {
      referenceKeys,
      elements,
      profile,
      ...(() => {
        // The script changes clothes on purpose: this scene's own costume. Otherwise each person's locked look.
        if (scene.costume?.trim() && changesClothes(scene as { description?: string | null; prompt?: string | null })) return { wardrobe: scene.costume.trim().slice(0, 500) };
        const looks = [...new Set(cast.map((character) => {
          const look = lockedLook(character, scene as { id: string; costume?: string | null; description?: string | null });
          return look ? (cast.length > 1 ? `${character.name} wears ${look}` : look) : null;
        }).filter((look): look is string => Boolean(look)))];
        // Photos of those outfits go to the first frame as wardrobe-only references.
        const photos = [...new Set(cast.map((character) => {
          const id = outfitFor(character, scene as { costume?: string | null; description?: string | null })?.photoAssetId;
          return id ? costumeKeys.get(id) : undefined;
        }).filter((key): key is string => Boolean(key)))];
        if (looks.length) return { wardrobe: looks.join('; ').slice(0, 500), wardrobeLocked: true, ...(photos.length ? { wardrobeKeys: photos.slice(0, 2) } : {}) };
        return scene.costume?.trim() ? { wardrobe: scene.costume.trim().slice(0, 500) } : {};
      })(),
      ...(singing ? { singing } : {}),
      ...(expression ? { expression: expression.slice(0, 400) } : {}),
      ...(measured !== undefined ? { articulation: measured } : {}),
      ...(movement ? { movement: movement.slice(0, 700) } : {}),
      ...(mover && clip ? { motionRef: { name: mover.name, ...clip } } : {}),
      ...(missing.length ? { missing } : {}),
    });
  }
  return out;
}
