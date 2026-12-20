/**
 * Venues from the scripts: VeloBot reads every script, finds which scenes happen in the same place, writes
 * each place down once as a venue (Venues & props, editable) and puts every scene in its venue. A place that
 * comes back is then the SAME place: one description, one picture, in every shot there.
 *
 *   planVenues      the reading (one AI call for the whole board)
 *   mergePlan       pure: which venues to create and which scene goes where. Venues that exist are reused and
 *                   never reworded; a venue the artist picked for a scene is never changed
 *   venuesFromScripts  the button in the Venues tab. Free
 *   linkNewScenes   the same after scripts were written, only when a scene has no venue yet. Never throws
 */
import { z } from 'zod';
import type { AuthContext } from '../middleware/authenticate.js';
import { parse } from '../studio/director.js';
import { sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { access, assertStage, load, touch, view } from './service.js';
import { parseDirection } from './songmap.js';
import { setRows, type SetRow } from './setPick.js';

export const MAX_VENUES = 24;

const PlanSchema = z.object({
  venues: z
    .array(
      z.object({
        existing: z.number().int().describe('The V number of an existing venue that is this place, or -1 for a new one'),
        name: z.string().describe('2-5 plain words the artist would call it ("Family compound", "Rooftop bar"). Never a time of day. No @.'),
        description: z
          .string()
          .describe(
            'What makes this place recognisable from any angle, so two shots there look like one location. FIRST, in at most 150 characters: what it is, its main surfaces and colours, its one landmark. Then: fixed furniture and set pieces and where they stand, the light sources that exist there, what lies beyond it. ' +
              'Only what stays put: no people, no action, no time of day, no weather, no camera words, no praise words. 40-80 words.',
          ),
        scenes: z.array(z.number().int()).describe('The S numbers of every scene shot here'),
      }),
    )
    .describe('One entry per real place. Every scene with a place is in exactly one.'),
});
export type VenuePlan = z.infer<typeof PlanSchema>;

const ROLE =
  'You are the location manager of a music video. Read every script and make the location list: the fewest real places that cover the scenes. ' +
  'The same place written in different words is ONE venue (“the old yard”, “his father’s compound at night”). Two rooms of one house are two venues when the scripts show different rooms. ' +
  'A place seen on a phone, in a photo or only mentioned is not a venue. A scene that names no place gets the place its action and neighbours imply. ' +
  'Keep to what the scripts say: a poor home stays poor, a grave stays plain; where the scripts leave the place open, design it the way a top production designer would for this video, real and buildable. Use an existing venue whenever it is the same place.';

type PlanScene = Pick<SceneRow, 'id' | 'venueId' | 'location' | 'timeOfDay' | 'description' | 'prompt'>;

export interface MergedPlan {
  /** New venues, in order, with the scenes they get. */
  create: { name: string; description: string; sceneIds: string[] }[];
  /** Existing venues that get more scenes. */
  link: { venueId: string; sceneIds: string[] }[];
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Pure. Scenes that already have a venue keep it; each scene goes to one venue; names stay unique. */
export function mergePlan(plan: VenuePlan, scenes: readonly PlanScene[], sets: readonly Pick<SetRow, 'id' | 'kind' | 'name'>[]): MergedPlan {
  const venues = sets.filter((set) => set.kind === 'VENUE');
  const taken = new Set(sets.map((set) => set.name.trim().toLowerCase()));
  const placed = new Set(scenes.filter((scene) => scene.venueId && venues.some((venue) => venue.id === scene.venueId)).map((scene) => scene.id));
  const out: MergedPlan = { create: [], link: [] };
  for (const item of plan.venues) {
    const sceneIds = [...new Set(item.scenes)].flatMap((index) => {
      const id = scenes[index]?.id;
      if (!id || placed.has(id)) return [];
      placed.add(id);
      return [id];
    });
    if (!sceneIds.length) continue;
    const name = item.name.replace(/[@\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const known = venues[item.existing] ?? venues.find((venue) => same(venue.name, name));
    if (known) {
      const linked = out.link.find((entry) => entry.venueId === known.id);
      if (linked) linked.sceneIds.push(...sceneIds);
      else out.link.push({ venueId: known.id, sceneIds });
      continue;
    }
    const twin = out.create.find((entry) => same(entry.name, name));
    if (twin) {
      twin.sceneIds.push(...sceneIds);
      continue;
    }
    const description = item.description.replace(/\s+/g, ' ').trim().slice(0, 1200);
    if (name.length < 2 || !description || venues.length + out.create.length >= MAX_VENUES) continue;
    // A prop may already have the name: scripts call both by name, so it is made different.
    let unique = name;
    for (let n = 2; taken.has(unique.toLowerCase()); n += 1) unique = `${name.slice(0, 76)} ${n}`;
    taken.add(unique.toLowerCase());
    out.create.push({ name: unique, description, sceneIds });
  }
  return out;
}

const line = (text: string | null | undefined, max: number): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export async function planVenues(video: { title: string; vision: string; place: string; look: string }, scenes: readonly PlanScene[], sets: readonly SetRow[]): Promise<VenuePlan> {
  const venues = sets.filter((set) => set.kind === 'VENUE');
  const text = [
    `<video title="${line(video.title, 100)}" look="${video.look}"><vision>${line(video.vision, 1200)}</vision>${video.place ? `<shot_in>${line(video.place, 300)}</shot_in>` : ''}</video>`,
    venues.length ? `<existing_venues>\n${venues.map((venue, index) => `V${index} ${venue.name}: ${line(venue.description, 220)}`).join('\n')}\n</existing_venues>` : '<existing_venues>none</existing_venues>',
    `<scenes>\n${scenes.map((scene, index) => `S${index} [${[line(scene.location, 120), line(scene.timeOfDay, 30)].filter(Boolean).join(', ') || 'no place written'}] ${line(scene.prompt || scene.description, 420)}`).join('\n')}\n</scenes>`,
  ].join('\n');
  const { data } = await parse('music-video', PlanSchema, ROLE, [{ type: 'text', text }], { effort: 'low' });
  return data;
}

async function run(workspaceId: string, projectId: string): Promise<{ created: number; linked: number }> {
  const { project, mv } = await load(workspaceId, projectId);
  const [scenes, sets] = await Promise.all([sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`, setRows(projectId)]);
  if (!scenes.some((scene) => !scene.venueId)) return { created: 0, linked: 0 };
  const direction = parseDirection(mv.direction);
  const plan = await planVenues({ title: project.title, vision: mv.vision, place: direction.shootLocation, look: direction.look }, scenes, sets);
  let linked = 0;
  let created = 0;
  await sql.begin(async (tx) => {
    // Two runs at once (the button and a board just written) would make every place twice.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`mv-venues:${projectId}`}))`;
    const [now, links] = await Promise.all([tx<SetRow[]>`SELECT * FROM mv_sets WHERE project_id = ${projectId} ORDER BY kind, position, created_at`, tx<{ id: string; venueId: string | null }[]>`SELECT id, venue_id FROM studio_scenes WHERE project_id = ${projectId}`]);
    const venueOf = new Map(links.map((row) => [row.id, row.venueId]));
    // (Read again inside the lock: V numbers belong to the list the AI saw, so they are only used when it did not change.)
    const unchanged = now.length === sets.length && now.every((set, index) => set.id === sets[index]!.id);
    const merged = mergePlan(
      unchanged ? plan : { venues: plan.venues.map((venue) => ({ ...venue, existing: -1 })) },
      scenes.map((scene) => ({ ...scene, venueId: venueOf.get(scene.id) ?? null })),
      now,
    );
    const put = async (venueId: string, sceneIds: string[]): Promise<void> => {
      const rows = await tx`UPDATE studio_scenes SET venue_id = ${venueId} WHERE project_id = ${projectId} AND id = ANY(${sceneIds}::uuid[]) AND venue_id IS NULL RETURNING id`;
      linked += rows.length;
    };
    for (const entry of merged.link) await put(entry.venueId, entry.sceneIds);
    let position = now.filter((set) => set.kind === 'VENUE').length;
    for (const entry of merged.create) {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO mv_sets (project_id, workspace_id, kind, position, name, description)
        VALUES (${projectId}, ${workspaceId}, 'VENUE', ${position}, ${entry.name}, ${entry.description}) RETURNING id`;
      position += 1;
      created += 1;
      await put(row!.id, entry.sceneIds);
    }
  });
  if (created || linked) await touch(projectId);
  logger.info({ projectId, created, linked }, 'venues made from the scripts');
  return { created, linked };
}

/** The button: venues for every place in the scripts, every scene in its venue. */
export async function venuesFromScripts(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, 'VENUES');
  const [{ total, open } = { total: 0, open: 0 }] = await sql<{ total: number; open: number }[]>`
    SELECT count(*)::int AS total, count(*) FILTER (WHERE venue_id IS NULL)::int AS open FROM studio_scenes WHERE project_id = ${projectId}`;
  if (!total) throw AppError.badRequest('There are no scripts yet: write the scene ideas (or let the director write the storyboard), then make the venues from them.');
  if (!open) return { created: 0, linked: 0, project: await view(auth, workspaceId, projectId) };
  const result = await run(workspaceId, projectId).catch((error: unknown) => {
    logger.warn({ err: error, projectId }, 'venues from scripts failed');
    throw new AppError(503, 'INTERNAL_ERROR', 'The scripts could not be read just now. Nothing was changed: try again in a minute.');
  });
  return { ...result, project: await view(auth, workspaceId, projectId) };
}

/** After scripts were written: the new scenes get their venues before the scripts are read. Never throws. */
export async function linkNewScenes(workspaceId: string, projectId: string): Promise<void> {
  await run(workspaceId, projectId).catch((error: unknown) => logger.warn({ err: error, projectId }, 'venues not made after writing the scripts'));
}

/** Every scene of a venue, set at once from the venue's card: ticked scenes move here, unticked ones are left without a venue. */
export async function setVenueScenes(auth: AuthContext, workspaceId: string, projectId: string, venueId: string, sceneIds: readonly string[]) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, 'VENUES');
  const [venue] = await sql`SELECT 1 FROM mv_sets WHERE id = ${venueId} AND project_id = ${projectId} AND kind = 'VENUE'`;
  if (!venue) throw AppError.notFound('Venue');
  await sql.begin(async (tx) => {
    await tx`UPDATE studio_scenes SET venue_id = NULL, setting = NULL, updated_at = now() WHERE project_id = ${projectId} AND venue_id = ${venueId} AND NOT (id = ANY(${[...sceneIds]}::uuid[]))`;
    await tx`UPDATE studio_scenes SET venue_id = ${venueId}, setting = NULL, updated_at = now() WHERE project_id = ${projectId} AND id = ANY(${[...sceneIds]}::uuid[]) AND venue_id IS DISTINCT FROM ${venueId}`;
  });
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}
