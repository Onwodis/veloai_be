/**
 * Recommended venues, looks and costumes on every scene card (the pure rules are in ideasPlan.ts).
 *
 *   askIdeas        the AI: three venues, three looks and up to three costumes a person for each scene, every one
 *                   with the words of the song it answers and what stops a viewer. The video's own venues come
 *                   first, each with a small change for the scene; the venue itself is never redesigned
 *   recommend       makes them for these scenes and saves them, a few scenes at a time (the cards fill up)
 *   recommendLater  the same in the background, after scripts were written. Never throws
 *   sceneIdeas      the button on one scene (optionally with what the artist wants: "rain, old money")
 *   boardIdeas      the button for every scene
 *   useIdeas        the artist's picks onto the scene, and onto the scenes that run on with it in the same place.
 *                   The script is then read again so it plays in that place, that light and those clothes
 *   useTopIdeas     the first pick of everything, on every scene that is not filmed yet
 *
 * All of it is free, and nothing is ever filmed by it.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AuthContext } from '../middleware/authenticate.js';
import { publishProgress } from '../realtime/events.js';
import { LOOK_IDS } from '../studio/cinema.js';
import { parseEdits } from '../studio/clipEdits.js';
import { parse } from '../studio/director.js';
import { json, sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import type { CharacterRow, Costume } from './cast.js';
import { contextText, type DirectorContext } from './director.js';
import { cleanIdeas, hasPickedLook, holdTogether, inSamePlace, momentOf, PER_KIND, wear, type CostumeIdea, type LookIdea, type RawIdeas, type SceneIdeas, type VenueIdea } from './ideasPlan.js';
import { thinking } from './scriptReading.js';
import { settleLater } from './scriptReady.js';
import { access, assertStage, directorContext, load, SCENE_STAGES, touch, view } from './service.js';
import { setRows, type SetRow } from './setPick.js';
import { MAX_VENUES } from './venuePlan.js';

/** Scenes per call: enough to see a moment as a whole, few enough for the cards to fill up as it goes. */
const GROUP = 6;
/** As many looks as a character may have (routes.ts). */
const MAX_LOOKS = 12;

/* ------------------------------------------------------------------ the AI */

const Why = z.string().describe('Why it belongs here: the sung words or the story beat it answers, quoted or named. At most 25 words, to the artist.');
const Hook = z.string().describe('The one physical thing in the frame that makes a viewer stop, and where it is. A picture, never an adjective. At most 18 words.');
export const IdeasSchema = z.object({
  scenes: z.array(
    z.object({
      index: z.number().int().describe('The S number of the scene'),
      venues: z
        .array(
          z.object({
            existing: z.number().int().describe('The V number of a venue the video already has, or -1 for a new one'),
            name: z.string().describe('The venue’s exact name; for a new one 2-5 plain words, no time of day, no @. A new venue offered for several scenes keeps the same name.'),
            description: z.string().describe('New venue only (empty otherwise): what makes it recognisable from any angle. First, in 150 characters, what it is, its surfaces, colours and its one landmark; then its fixed furniture, its light sources, what lies beyond. No people, no hour, no weather. 40-70 words.'),
            touch: z.string().describe('What the crew did to this place for THIS scene only, at most 14 words. One or two real things.'),
            why: Why,
            hook: Hook,
          }),
        )
        .max(PER_KIND),
      looks: z
        .array(
          z.object({
            name: z.string().describe('2-5 words'),
            timeOfDay: z.string().describe('1-3 words: "dusk", "late night"'),
            light: z.string().describe('Where the light really comes from, what it falls on and its colour. At most 16 words.'),
            grade: z.enum(LOOK_IDS).describe('The finish. natural unless the story asks for another; scenes of one story thread keep one.'),
            why: Why,
            hook: Hook,
          }),
        )
        .max(PER_KIND),
      costumes: z
        .array(
          z.object({
            characterIndex: z.number().int().describe('The C number of a person in this scene'),
            look: z.string().describe('The exact name of a look they already have, when that is the one; empty for a new look'),
            name: z.string().describe('2-5 words (the same as look when they have it)'),
            description: z.string().describe('New look only (empty otherwise): garment by garment, cut, fabric, exact colour, how it is worn and how worn it is. 25-50 words.'),
            palette: z.string(),
            accessories: z.string().describe('Empty when none'),
            footwear: z.string(),
            why: Why,
            hook: Hook,
          }),
        )
        .describe(`Up to ${PER_KIND} for each person in the scene, the best first; empty when nobody from the cast is in it`),
    }),
  ),
});

export const IDEAS_ROLE =
  'You are the production designer, the director of photography and the stylist of a music video, sitting with the artist before the shoot. For every scene in <offer> give three venues, three looks and, for each person in it, two or three costumes. ' +
  'The first of each is the one you would fight for; the others are real alternatives that would make a different scene, not the same idea in other words.\n' +
  'STORY comes first: a choice is earned by the words sung under the scene, by what happens in it and by where it stands in the video. Say which in `why`.\n' +
  'ATTENTION comes from one concrete image the place, the light or the clothes put in the frame: something out of scale, a colour that does not belong, a thing in motion behind a still face, a contrast between where they are and what they wear. Name it in `hook`. Never "stunning", "cinematic", "striking".\n' +
  'VENUES. A video is strongest in few places, returned to, so use the venues it has wherever the story allows; the first pick of a scene already in a venue is nearly always that venue. A venue is never redesigned: its building, surfaces, colours, furniture and landmark stay exactly as described, and `touch` is the small change the crew made there for this scene, ' +
  'which a viewer reads as time passing or as feeling (plastic chairs stacked after the guests left, rain still dripping from the zinc, one lamp moved to the doorstep). It must be possible in that place in an hour, agree with the touches of the scenes before and after there, and never add luxury, crowds or effects the story does not have. ' +
  'Where the story has room for it one option is a NEW place, daring and real, that can be found or built in the world of the video. No place the words contradict.\n' +
  'LOOKS are the hour and the light: real sources that exist in that place, falling on something. No haze, glow, neon or rim light without a lamp that makes it.\n' +
  'COSTUMES. Choose from the looks a person already has whenever one fits, by its exact name. A new look is what this person would really put on for this moment, in this place and weather, and can move and sing in. Contrast with the background so they stand out. Never describe face, body, skin or hair; no earrings, piercings or tattoos unless a look they have shows them.\n' +
  'CONTINUITY. A scene marked runs_on is the same moment as the scene before it: give it the same first venue, touch, look and costumes as that scene. Nobody changes clothes inside a moment; a new place or another day may bring a change, for a reason in the story.\n' +
  'REALISM. Everything could be photographed today with a real crew. Poor homes, wards, graves and childhood stay plain: there attention comes from the frame and the light, never from luxury. With look="glossy" a rich scene may hold one or two luxurious things.\n' +
  'Write to the artist in plain, short English.';

const line = (text: string | null | undefined, max: number): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

type IdeaRow = Pick<SceneRow, 'id' | 'description' | 'prompt' | 'location' | 'timeOfDay' | 'venueId' | 'characterIds' | 'costume' | 'lyric' | 'durationSec' | 'lipSync' | 'setting' | 'shotApprovedAt'>;
type IdeaSet = Pick<SetRow, 'id' | 'name' | 'description'>;

/** One call: ideas for these scenes (indexes into the whole board). `offered`: new venues offered for earlier scenes. */
export async function askIdeas(context: DirectorContext, scenes: readonly IdeaRow[], indexes: readonly number[], venues: readonly IdeaSet[], offered: readonly VenueIdea[], wish?: string): Promise<Map<string, SceneIdeas>> {
  const venueName = (id: string | null | undefined): string => venues.find((venue) => venue.id === id)?.name ?? '';
  const people = (scene: IdeaRow): string => scene.characterIds.flatMap((id) => { const at = context.characters.findIndex((item) => item.id === id); return at < 0 ? [] : [`C${at} ${context.characters[at]!.name}`]; }).join(', ');
  const board = scenes.map((scene, index) => `S${index} [${[venueName(scene.venueId) || line(scene.location, 60), line(scene.timeOfDay, 24)].filter(Boolean).join(', ') || 'no place'}] ${line(scene.description, 150)}`).join('\n');
  const offer = indexes
    .map((index) => {
      const scene = scenes[index]!;
      const before = scenes[index - 1];
      const now = [scene.setting?.touch ? `touch: ${scene.setting.touch}` : '', scene.setting?.light ? `light: ${scene.setting.light}` : ''].filter(Boolean).join('; ');
      return [
        `<scene n="S${index}" seconds="${scene.durationSec}" lip_synced="${scene.lipSync}"${before && inSamePlace(before, scene) ? ` runs_on="S${index - 1}"` : ''}>`,
        `<now>${[venueName(scene.venueId) ? `venue ${venueName(scene.venueId)}` : line(scene.location, 160), line(scene.timeOfDay, 24), now].filter(Boolean).join(', ')}</now>`,
        `<what_happens>${line(scene.prompt || scene.description, 700)}</what_happens>`,
        `<words_under_it>${line(scene.lyric, 300) || '(music only)'}</words_under_it>`,
        `<people>${people(scene) || 'nobody from the cast'}</people>`,
        scene.costume ? `<wearing>${line(scene.costume, 300)}</wearing>` : '',
        '</scene>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
  const { data } = await parse(
    'music-video',
    IdeasSchema,
    IDEAS_ROLE,
    [
      {
        type: 'text',
        text: [
          contextText({ ...context, scenes: [], venues: [], accessories: [] }),
          `<venues>\n${venues.map((venue, index) => `V${index} ${venue.name}: ${line(venue.description, 400)}`).join('\n') || 'none yet'}\n</venues>`,
          offered.length ? `<new_venues_offered_so_far>\n${offered.map((venue) => `${venue.name}: ${line(venue.description, 200)}`).join('\n')}\n</new_venues_offered_so_far>` : '',
          `<all_scenes>\n${board}\n</all_scenes>`,
          wish ? `<the_artist_wants>${line(wish, 400)}</the_artist_wants> (every first pick answers this; it wins over your taste, not over the story)` : '',
          `<offer>\n${offer}\n</offer>`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
    { cache: true, effort: 'low' },
  );
  const out = new Map<string, SceneIdeas>();
  for (const [position, item] of data.scenes.entries()) {
    const index = indexes.includes(item.index) ? item.index : indexes[position];
    const scene = index === undefined ? undefined : scenes[index];
    if (!scene || out.has(scene.id)) continue;
    const ideas = cleanIdeas(item as RawIdeas, scene, venues, context.characters);
    // A new place offered before keeps its first description: one place, not two with one name.
    for (const venue of ideas.venues) if (!venue.venueId) venue.description = offered.find((old) => old.name.toLowerCase() === venue.name.toLowerCase())?.description ?? venue.description;
    out.set(scene.id, ideas);
  }
  return out;
}

/* ------------------------------------------------------------------ making them */

/** The board without text cards (a card has no place, no light and no clothes). */
const boardRows = (projectId: string): Promise<SceneRow[]> => sql<SceneRow[]>`
  SELECT s.* FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id
  WHERE s.project_id = ${projectId} AND COALESCE(t.engine, '') <> 'text card' ORDER BY s.position`;

const open = (scene: SceneRow): boolean => !scene.shotApprovedAt && (scene.prompt ?? scene.description).trim() !== '';

async function recommend(workspaceId: string, projectId: string, wanted: (scene: SceneRow) => boolean, wish?: string): Promise<{ made: number; failed: number }> {
  const first = await boardRows(projectId);
  const ids = first.filter((scene) => open(scene) && wanted(scene) && !thinking.has(scene.id)).map((scene) => scene.id);
  const result = { made: 0, failed: 0 };
  if (!ids.length) return result;
  const done = thinking.start(ids);
  try {
    const { project, mv } = await load(workspaceId, projectId);
    const [context, sets] = await Promise.all([directorContext(project, mv), setRows(projectId)]);
    const venues = sets.filter((set) => set.kind === 'VENUE');
    const offered: VenueIdea[] = [];
    const ready = new Map<string, SceneIdeas>(first.flatMap((scene) => (scene.ideas && !ids.includes(scene.id) ? [[scene.id, scene.ideas] as const] : [])));
    let lastError: unknown;
    // In order, not at once: each group knows the new places offered before it.
    for (let at = 0; at < ids.length; at += GROUP) {
      const group = ids.slice(at, at + GROUP);
      try {
        const ideas = await askIdeas(context, first, group.map((id) => first.findIndex((scene) => scene.id === id)), venues, offered, wish);
        for (const [id, item] of ideas) ready.set(id, item);
        // Asked again for one scene, its first pick is the answer to the wish, not the scene before's.
        if (!wish) holdTogether(first, ready);
        for (const id of group) {
          const item = ready.get(id);
          if (!item) {
            result.failed += 1;
            continue;
          }
          for (const venue of item.venues) if (!venue.venueId && !offered.some((old) => old.name.toLowerCase() === venue.name.toLowerCase())) offered.push(venue);
          await sql`UPDATE studio_scenes SET ideas = ${json(item)} WHERE id = ${id}`;
          result.made += 1;
        }
        await touch(projectId);
        if (at + GROUP < ids.length) publishProgress({ kind: 'studio', workspaceId, projectId, stage: 'STORY', status: 'RUNNING', progress: Math.round(((at + GROUP) / ids.length) * 100), detail: 'venues, looks and costumes' });
      } catch (error) {
        lastError = error;
        result.failed += group.length;
        logger.warn({ err: error, projectId, scenes: group.length }, 'scene ideas: a group was not answered');
      }
    }
    if (!result.made && lastError) throw lastError;
  } finally {
    done();
    // The page polls for changes: the cards stop showing "designing" also when nothing more was saved.
    await touch(projectId).catch(() => undefined);
  }
  logger.info({ projectId, ...result }, 'scene ideas made');
  return result;
}

/** In the background, after scripts were written. `all`: also scenes that have ideas (their scripts are new). Never throws. */
export function recommendLater(workspaceId: string, projectId: string, options: { sceneIds?: readonly string[]; all?: boolean } = {}): void {
  void recommend(workspaceId, projectId, (scene) => (!options.sceneIds || options.sceneIds.includes(scene.id)) && (Boolean(options.all) || !scene.ideas))
    .catch((error: unknown) => logger.warn({ err: error, projectId }, 'scene ideas not made'))
    .finally(() => publishProgress({ kind: 'studio', workspaceId, projectId, stage: 'STORY', status: 'DONE', progress: 100, detail: 'venues, looks and costumes' }));
}

async function editable(auth: AuthContext, workspaceId: string, projectId: string): Promise<void> {
  await access(auth, workspaceId, true);
  assertStage((await load(workspaceId, projectId)).mv, ...SCENE_STAGES);
}

/** The button on one scene: answered when they are there. */
export async function sceneIdeas(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, wish?: string) {
  await editable(auth, workspaceId, projectId);
  if (thinking.has(sceneId)) await thinking.wait(sceneId);
  else {
    const result = await recommend(workspaceId, projectId, (scene) => scene.id === sceneId, wish).catch((error: unknown) => {
      logger.warn({ err: error, sceneId }, 'scene ideas failed');
      return null;
    });
    if (!result || result.failed) throw new AppError(503, 'INTERNAL_ERROR', 'No ideas came back just now. Nothing was changed: try again in a minute.');
    if (!result.made) throw AppError.badRequest('This scene has nothing to design for: it is locked, a text card, or has no script yet.');
  }
  return view(auth, workspaceId, projectId);
}

/** The button for the whole board: made in the background, the cards fill up as they come. */
export async function boardIdeas(auth: AuthContext, workspaceId: string, projectId: string, again: boolean) {
  await editable(auth, workspaceId, projectId);
  const rows = (await boardRows(projectId)).filter(open);
  if (!rows.length) throw AppError.badRequest('There are no scripts to design for yet: write the scenes first.');
  recommendLater(workspaceId, projectId, { all: again });
  // (One turn of the event loop: the view then shows the cards as being worked on.)
  await new Promise((resolve) => setTimeout(resolve, 400));
  return view(auth, workspaceId, projectId);
}

/* ------------------------------------------------------------------ using them */

interface Picks {
  venue?: VenueIdea | undefined;
  look?: LookIdea | undefined;
  costumes: CostumeIdea[];
}

/** Saves the picks of every scene given, all or nothing. Returns the scenes that changed. */
async function put(projectId: string, picks: ReadonlyMap<string, Picks>): Promise<string[]> {
  const changed: string[] = [];
  await sql.begin(async (tx) => {
    // The same lock as venues made from scripts: one place is never made twice.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`mv-venues:${projectId}`}))`;
    const [project] = await tx<{ workspaceId: string }[]>`SELECT workspace_id FROM studio_projects WHERE id = ${projectId}`;
    const sets = [...(await tx<SetRow[]>`SELECT * FROM mv_sets WHERE project_id = ${projectId} ORDER BY kind, position, created_at`)];
    const people = await tx<CharacterRow[]>`SELECT * FROM mv_characters WHERE project_id = ${projectId}`;
    const scenes = await tx<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position FOR UPDATE`;

    const venueFor = async (idea: VenueIdea): Promise<SetRow> => {
      const venues = sets.filter((set) => set.kind === 'VENUE');
      const known = venues.find((set) => set.id === idea.venueId) ?? venues.find((set) => set.name.toLowerCase() === idea.name.toLowerCase());
      if (known) return known;
      if (venues.length >= MAX_VENUES) throw AppError.badRequest(`This video already has ${MAX_VENUES} venues: delete one in Venues & props, or pick one of them.`);
      // A prop may already have the name: scripts call both by name.
      let name = idea.name;
      for (let n = 2; sets.some((set) => set.name.toLowerCase() === name.toLowerCase()); n += 1) name = `${idea.name.slice(0, 76)} ${n}`;
      const [row] = await tx<SetRow[]>`
        INSERT INTO mv_sets (project_id, workspace_id, kind, position, name, description)
        VALUES (${projectId}, ${project!.workspaceId}, 'VENUE', ${venues.length}, ${name}, ${idea.description}) RETURNING *`;
      sets.push(row!);
      return row!;
    };
    const lookFor = async (person: CharacterRow, idea: CostumeIdea): Promise<string> => {
      const known = person.costumes.find((look) => look.name.toLowerCase() === idea.name.toLowerCase());
      if (known) return known.name;
      const costumes: Costume[] = [...person.costumes];
      if (!costumes.length) {
        // Their first look is what they wear wherever nothing is picked: what they wore until now keeps that place.
        const usual = scenes.find((scene) => scene.characterIds.includes(person.id) && scene.costume?.trim())?.costume?.trim();
        if (usual) costumes.push({ id: randomUUID(), name: 'Usual look', description: usual.slice(0, 800) });
      }
      if (costumes.length >= MAX_LOOKS) throw AppError.badRequest(`${person.name} already has ${MAX_LOOKS} looks: delete one in Characters, or pick one of them.`);
      const { name, description, palette, accessories, footwear } = idea;
      costumes.push({ id: randomUUID(), name, description, ...(palette ? { palette } : {}), ...(accessories ? { accessories } : {}), ...(footwear ? { footwear } : {}) });
      person.costumes = costumes;
      await tx`UPDATE mv_characters SET costumes = ${json(costumes)}, updated_at = now() WHERE id = ${person.id}`;
      return name;
    };

    for (const scene of scenes) {
      const pick = picks.get(scene.id);
      if (!pick || scene.shotApprovedAt) continue;
      const venue = pick.venue ? await venueFor(pick.venue) : null;
      const moved = Boolean(venue && venue.id !== scene.venueId);
      const setting = {
        // Another place: what was done to the old one, and the lamps that stood there, do not come along.
        ...(moved ? {} : (scene.setting ?? {})),
        ...(pick.venue ? { touch: pick.venue.touch } : {}),
        ...(pick.look ? { light: pick.look.light } : {}),
      };
      let costume = scene.costume;
      for (const idea of pick.costumes) {
        const person = people.find((item) => item.id === idea.characterId);
        if (person && scene.characterIds.includes(person.id)) costume = wear(costume, person, await lookFor(person, idea), scene.characterIds.length === 1);
      }
      const edits = parseEdits(scene.edits);
      await tx`
        UPDATE studio_scenes SET
          venue_id = ${venue?.id ?? scene.venueId ?? null}, location = ${venue?.name ?? scene.location},
          time_of_day = ${pick.look?.timeOfDay || scene.timeOfDay}, costume = ${costume},
          setting = ${setting.touch || setting.light ? json(setting) : null},
          edits = ${pick.look && edits.look !== pick.look.grade ? json({ ...edits, look: pick.look.grade }) : json(scene.edits ?? {})},
          updated_at = now()
        WHERE id = ${scene.id}`;
      changed.push(scene.id);
    }
  });
  return changed;
}

/** The picks of one scene; `together`: the scenes that run on with it in the same place get them too. */
export async function useIdeas(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, input: { venue?: string | undefined; look?: string | undefined; costumes: string[]; together: boolean }) {
  await editable(auth, workspaceId, projectId);
  const rows = await boardRows(projectId);
  const index = rows.findIndex((row) => row.id === sceneId);
  const scene = rows[index];
  if (!scene) throw AppError.notFound('Scene');
  if (scene.shotApprovedAt) throw AppError.badRequest('This scene is locked: unlock it first.');
  const ideas = scene.ideas;
  const pick: Picks = {
    venue: ideas?.venues.find((item) => item.id === input.venue),
    look: ideas?.looks.find((item) => item.id === input.look),
    costumes: ideas?.costumes.filter((item) => input.costumes.includes(item.id)) ?? [],
  };
  if ((input.venue && !pick.venue) || (input.look && !pick.look) || pick.costumes.length !== input.costumes.length) throw AppError.conflict('These ideas were replaced by newer ones: pick again from the list.');
  if (!pick.venue && !pick.look && !pick.costumes.length) throw AppError.badRequest('Pick a venue, a look or a costume first.');
  const picks = new Map<string, Picks>([[sceneId, pick]]);
  if (input.together) {
    for (const other of momentOf(rows, index)) {
      // Same place at another hour keeps its own light.
      const sameHour = (other.timeOfDay ?? '').trim().toLowerCase() === (scene.timeOfDay ?? '').trim().toLowerCase();
      picks.set(other.id, { ...pick, look: sameHour ? pick.look : undefined });
    }
  }
  const changed = await put(projectId, picks);
  await touch(projectId);
  settleLater(workspaceId, projectId, changed);
  return { changed: changed.length, project: await view(auth, workspaceId, projectId) };
}

/** The director's first picks on every scene not filmed and not dressed by the artist yet. */
export async function useTopIdeas(auth: AuthContext, workspaceId: string, projectId: string) {
  await editable(auth, workspaceId, projectId);
  const [rows, people, filmed] = await Promise.all([
    boardRows(projectId),
    sql<CharacterRow[]>`SELECT * FROM mv_characters WHERE project_id = ${projectId}`,
    sql<{ sceneId: string }[]>`SELECT DISTINCT scene_id FROM studio_takes WHERE project_id = ${projectId} AND status NOT IN ('FAILED', 'CANCELED')`,
  ]);
  const done = new Set(filmed.map((row) => row.sceneId));
  const picks = new Map<string, Picks>();
  for (const scene of rows) {
    if (!scene.ideas || !open(scene) || done.has(scene.id)) continue;
    const { venues, looks, costumes } = scene.ideas;
    const mine = !hasPickedLook(scene, people);
    picks.set(scene.id, {
      // What the artist already picked by hand here stays.
      // (A scene that has its venue keeps it: the pick is then what is done to that place.)
      venue: scene.setting?.touch ? undefined : scene.venueId ? venues.find((item) => item.venueId === scene.venueId) : venues[0],
      look: scene.setting?.light ? undefined : looks[0],
      costumes: mine ? scene.characterIds.flatMap((id) => costumes.find((item) => item.characterId === id) ?? []) : [],
    });
  }
  for (const [id, pick] of picks) if (!pick.venue && !pick.look && !pick.costumes.length) picks.delete(id);
  if (!picks.size) throw AppError.badRequest('There is nothing to fill in: every scene is filmed, already has its picks, or has no recommendations yet.');
  const changed = await put(projectId, picks);
  await touch(projectId);
  settleLater(workspaceId, projectId, changed);
  return { changed: changed.length, project: await view(auth, workspaceId, projectId) };
}
