/**
 * Who is in a scene, as the image/video models need it: reference images
 * (photos + frames from the character's videos, lead first) and one written
 * description per character with the costume they wear in that scene.
 * Used by studio/service.ts → generate() for MUSIC_VIDEO projects.
 */
import { sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { captureFor, lineMatch, type CharacterCapture } from './capturePlan.js';
import { impliedCast } from './impliedCast.js';
import { bodyLine, movementLine, vibeAt, type CharacterVibe } from './vibe.js';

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
  /** How each singer sings, studied from their own videos (for lip-synced and sung shots). */
  singing?: string | undefined;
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
 * `sung`: the words heard under each scene. A lip-synced scene whose singer did a performance
 * capture starts from the capture's stills of those very lines (how THEIR face sings them) and
 * carries what their face does on each line.
 */
export async function sceneCasts(
  projectId: string,
  scenes: Pick<SceneRow, 'id' | 'characterIds' | 'costume' | 'lipSync'>[],
  sung?: (sceneId: string) => string,
  /** Where each scene sits on the mix, and the mix's file: a vibe recorded to this mix gives each scene its own slice. */
  timing?: { mixKey: string | null; at: (sceneId: string) => { start: number; seconds: number } | null },
): Promise<Map<string, SceneCast>> {
  const out = new Map<string, SceneCast>();
  const wanted = scenes.filter((scene) => (scene.characterIds ?? []).length > 0);
  if (wanted.length === 0) return out;
  const characters = await sql<CharacterRow[]>`SELECT * FROM mv_characters WHERE project_id = ${projectId}`;
  const byId = new Map(characters.map((character) => [character.id, character]));
  // References are the cast's REAL photos only. Frames this video generated are never fed back in as
  // references: each generation inherits the last one's rendering and drifts toward an "AI look"
  // (smooth, painted, doll-like faces with flat emotion). Consistency comes from the same real photos
  // every time, plus the identity text below.
  for (const scene of wanted) {
    const cast = scene.characterIds.map((id) => byId.get(id)).filter((item): item is CharacterRow => Boolean(item));
    if (cast.length === 0) continue;
    const perCharacter = Math.max(1, Math.floor(MAX_REFERENCES / cast.length));
    // Their own way of singing, studied from their videos: the face moves like THEM, not a generic
    // singer. Its own field (the lip-sync and performance prompts carry it), so the profile stays
    // short enough that the identity lines below are never trimmed.
    // The lines this scene sings, as each captured singer sang them.
    const heard = scene.lipSync && sung ? sung(scene.id) : '';
    const captured = new Map(
      cast.map((character) => {
        const capture = (character as CharacterRow & { capture?: CharacterCapture | null }).capture;
        return [character.id, heard && capture ? captureFor(capture, lineMatch(capture.lines, heard)) : { stills: [], notes: [] as string[] }] as const;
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
    // Each person's references, grouped by person in the order listed: capture face first, then photos.
    const referenceKeys = cast
      .flatMap((character) => {
        const face = faces.get(character.id) ?? [];
        return [...face.slice(0, Math.max(1, Math.ceil(perCharacter / 2))), ...character.referenceKeys].slice(0, perCharacter);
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
    const profile = cast
      .map((character, index) => {
        const description = character.prompt || character.profile || '';
        return `Person ${index + 1}, ${character.name} (${ROLE_LABEL[character.role]}${character.isArtist ? ', the artist' : ''}): ${description}`;
      })
      // Measured from their own full-length video: height and frame hold in every shot.
      .concat(cast.flatMap((character) => (character.vibe ? [bodyLine(character.name, character.vibe)].filter(Boolean) : [])))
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
      .join('\n');
    // The video model's identity elements: each person's real photos (never a generated frame), plus
    // stills of their peak expressions from the videos the artist uploaded of them (real footage of the
    // same face mid-song: how THEIR brows, eyes and mouth move), used on the singing shots.
    const elements = cast
      .filter((character) => character.referenceKeys.length > 0 || faces.get(character.id)?.length)
      .map((character) => {
        const face = faces.get(character.id) ?? [];
        // Capture face first (the frontal image), then the casting photos.
        const keys = [...face.slice(0, 2), ...character.referenceKeys].slice(0, 4);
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
      ...(scene.costume?.trim() ? { wardrobe: scene.costume.trim().slice(0, 500) } : {}),
      ...(singing ? { singing } : {}),
      ...(measured !== undefined ? { articulation: measured } : {}),
      ...(movement ? { movement: movement.slice(0, 700) } : {}),
      ...(mover && clip ? { motionRef: { name: mover.name, ...clip } } : {}),
      ...(missing.length ? { missing } : {}),
    });
  }
  return out;
}
