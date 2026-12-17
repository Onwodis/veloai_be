/**
 * Before a scene is filmed, and continuing a performance.
 *
 *   preflightScene   the director reads the scene against the storyline (cast, venue, props, wardrobe, the
 *                    lyric, the scenes either side, the vision) for what is likely to make the video engine
 *                    film something else: two actions in one shot, people it can't tell apart, the artist in a
 *                    scene that keeps them out, signs and text, impossible moves… It answers with the issues,
 *                    the fix for each and a rewrite. Free (a text answer), cached per scene text, so filming
 *                    the same scene again asks nothing.
 *   applyPreflight   writes the rewrite onto the scene (approval kept), ready to film.
 *   continueFrom     this scene continues the performance of another: the same singer(s), outfit, venue and
 *                    props, lip-synced to its own part of the song, picking up where that scene left off.
 *                    The moves stay editable.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuthContext } from '../middleware/authenticate.js';
import { parse } from '../studio/director.js';
import { json, sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { access, assertStage, load, SCENE_STAGES, touch, view } from './service.js';
import { setRows, setsForScene } from './setPick.js';
import { MAX_PARTS, scriptBasis, type SplitState } from './shotSplit.js';

const CheckSchema = z.object({
  risk: z.enum(['clear', 'minor', 'likely-wrong']).describe('clear: films as written; minor: small risks; likely-wrong: the engine will probably film something else.'),
  issues: z
    .array(
      z.object({
        problem: z.string().describe('What in the scene is likely to confuse the video engine, quoting the words.'),
        why: z.string().describe('What the engine would probably film instead.'),
        fix: z.string().describe('The concrete change that removes the confusion.'),
      }),
    )
    .max(6),
  description: z.string().describe("The scene's description rewritten with every fix (same intent, same story beat)."),
  prompt: z.string().describe('The shot prompt rewritten with every fix: one clear action, who is in frame and how they look, where, the camera; 50-110 words.'),
  moments: z
    .array(z.string())
    .max(6)
    .describe('Every separate moment the scene asks for, in order, a few words each (a new action, place, time or story beat that one continuous shot cannot show). Exactly one item when one shot can film it.'),
});
export type Preflight = z.infer<typeof CheckSchema>;

const SYSTEM =
  'You are the first assistant director checking a music-video shot before it is filmed by an AI video engine (one continuous 5-10 s shot, no cuts). ' +
  'Find what in the scene is likely to make the engine film something OTHER than intended, and only that (not taste). Typical traps: more than one action or a story that changes inside one shot; ' +
  'a time jump, a flashback or two places in one shot; people it cannot tell apart, or a number of people left vague; the artist written into a scene the story keeps them out of (or missing from one they lead); ' +
  'readable text, signs, logos, numbers or screens; complex hand work, fights, choreography or crowds doing one exact thing; reflections and mirrors; animals and children doing precise actions; ' +
  'a singing (lip-synced) shot where the face is turned away, covered or tiny; wardrobe, venue or props that contradict the cast, venue and props given; a moment that does not follow from the scenes either side. ' +
  'A scene holding more than one moment ("she gives birth, then years later sings on stage") cannot be fixed by rewording: list each moment in `moments` so it can be split into one scene per moment. ' +
  'For each real issue give the fix. Then rewrite the description and the shot prompt with every fix, keeping the intent and the story beat. If nothing is likely to go wrong, risk "clear", no issues, and the text unchanged.';

const cache = new Map<string, { at: number; result: Preflight }>();
const CACHE_MS = 60 * 60_000;

async function context(projectId: string, sceneId: string) {
  const [scenes, characters, sets] = await Promise.all([
    sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`,
    sql<{ id: string; name: string; role: string; isArtist: boolean; costumes: { name: string; description: string }[] }[]>`SELECT id, name, role, is_artist, costumes FROM mv_characters WHERE project_id = ${projectId} ORDER BY position`,
    setRows(projectId),
  ]);
  const at = scenes.findIndex((scene) => scene.id === sceneId);
  const scene = scenes[at];
  if (!scene) throw AppError.notFound('Scene');
  return { scene, before: scenes[at - 1], after: scenes[at + 1], characters, sets, number: at + 1 };
}

export async function preflightScene(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string): Promise<Preflight & { cached: boolean }> {
  await access(auth, workspaceId, false);
  const { mv } = await load(workspaceId, projectId);
  const { scene, before, after, characters, sets, number } = await context(projectId, sceneId);
  const picks = setsForScene(scene, sets);
  const cast = characters.filter((character) => scene.characterIds.includes(character.id));
  const text = [
    `The video: ${mv.genre ? `${mv.genre}. ` : ''}${mv.vision.trim().slice(0, 700)}`,
    `Scene ${number} (${scene.durationSec} s, ${scene.lipSync ? 'lip-synced: the cast sings to camera' : 'no singing on screen'}, shot: ${scene.shot}).`,
    `Description: ${scene.description}`,
    `Shot prompt: ${scene.prompt ?? '(none yet)'}`,
    `In the shot (ticked cast): ${cast.length ? cast.map((character) => `${character.name} (${character.role.toLowerCase()}${character.isArtist ? ', the artist' : ''})`).join(', ') : 'nobody ticked'}.`,
    `The whole cast: ${characters.map((character) => `${character.name}${character.isArtist ? ' (the artist)' : ''}`).join(', ') || 'none'}.`,
    scene.costume ? `Wardrobe: ${scene.costume}` : '',
    picks.venue ? `Venue: ${picks.venue.name}: ${picks.venue.description}` : scene.location ? `Location: ${scene.location}${scene.timeOfDay ? `, ${scene.timeOfDay}` : ''}` : '',
    picks.props.length ? `Props: ${picks.props.map((prop) => `${prop.name}: ${prop.description}`).join('; ')}` : '',
    scene.lyric ? `Lyric heard under it: "${scene.lyric}"` : '',
    before ? `The scene before: ${before.description}` : 'It opens the video.',
    after ? `The scene after: ${after.description}` : 'It ends the video.',
  ]
    .filter(Boolean)
    .join('\n');
  const key = createHash('sha256').update(text).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    await adviseSplit(scene, hit.result.moments);
    return { ...hit.result, cached: true };
  }
  try {
    const { data } = await parse('music-video', CheckSchema, SYSTEM, [{ type: 'text', text }], { effort: 'low' });
    const result: Preflight = { ...data, description: data.description.trim().slice(0, 1000) || scene.description, prompt: data.prompt.trim().slice(0, 2000) || scene.prompt || scene.description };
    cache.set(key, { at: Date.now(), result });
    await adviseSplit(scene, result.moments);
    if (cache.size > 500) for (const [entry, value] of cache) if (Date.now() - value.at > CACHE_MS) cache.delete(entry);
    return { ...result, cached: false };
  } catch (error) {
    // The check never blocks filming: unavailable, the scene goes as written.
    logger.warn({ err: error, sceneId }, 'scene preflight unavailable');
    return { risk: 'clear', issues: [], description: scene.description, prompt: scene.prompt ?? scene.description, moments: [], cached: false };
  }
}

/**
 * Several moments in one scene: the director's count goes on the scene as split advice (shotSplit.ts
 * hint), so the storyboard card, the scene editor and the check itself offer "Split into moment scenes".
 * Not when the artist already chose to keep this script as one shot.
 */
async function adviseSplit(scene: SceneRow, moments: readonly string[]): Promise<void> {
  const beats = moments.map((moment) => moment.trim().slice(0, 120)).filter(Boolean);
  if (beats.length < 2) return;
  const basis = scriptBasis(scene);
  if (scene.split?.kept === basis || (scene.split?.hint?.basis === basis && scene.split.hint.shots === beats.length)) return;
  const state: SplitState = { ...(scene.split ?? {}), hint: { shots: Math.min(MAX_PARTS, beats.length), beats, basis } };
  await sql`UPDATE studio_scenes SET split = ${json(state)} WHERE id = ${scene.id}`.catch((error: unknown) => logger.warn({ err: error, sceneId: scene.id }, 'split advice not saved'));
}

/** Writes the checked rewrite onto the scene (approval kept). */
export async function applyPreflight(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, input: { description: string; prompt: string }) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  const updated = await sql`
    UPDATE studio_scenes SET description = ${input.description.slice(0, 1000)}, prompt = ${input.prompt.slice(0, 2000)}, updated_at = now()
    WHERE id = ${sceneId} AND project_id = ${projectId} RETURNING id`;
  if (!updated.length) throw AppError.notFound('Scene');
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

/**
 * This scene continues another's performance: the same singers, outfit, venue and props, lip-synced to its
 * own part of the song (its place on the timeline is unchanged), picking up where that scene left off.
 */
export async function continueFrom(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, sourceId: string) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  if (sceneId === sourceId) throw AppError.badRequest('Pick another scene to continue from.');
  const rows = await sql<SceneRow[]>`SELECT * FROM studio_scenes WHERE project_id = ${projectId} AND id IN ${sql([sceneId, sourceId])}`;
  const target = rows.find((row) => row.id === sceneId);
  const source = rows.find((row) => row.id === sourceId);
  if (!target || !source) throw AppError.notFound('Scene');
  if (!source.characterIds.length) throw AppError.badRequest('That scene has nobody in it to continue: pick a scene with the singer in it.');
  const [{ number } = { number: source.position + 1 }] = await sql<{ number: number }[]>`
    SELECT count(*)::int AS number FROM studio_scenes WHERE project_id = ${projectId} AND position <= ${source.position} AND COALESCE(edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb`;
  const place = [source.location, source.timeOfDay].filter(Boolean).join(', ');
  const description = `Continues the performance from scene ${number}: the same singer, outfit and place, singing this part of the song. ${source.description}`.slice(0, 1000);
  const prompt =
    `The same performance continues from the shot before at the same place: the same person, the same outfit, hair and make-up, the same set, props and light${place ? ` (${place})` : ''}. ` +
    'They sing this part of the song to the camera, picking up exactly where they left off: face toward the camera, mouth clear, the body riding the groove with small, confident moves. ' +
    (source.prompt ?? source.description);
  await sql`
    UPDATE studio_scenes SET
      character_ids = ${source.characterIds}::uuid[], features_subject = true, lip_sync = true, mode = 'PERFORMANCE',
      costume = ${source.costume}, location = ${source.location}, time_of_day = ${source.timeOfDay}, venue_id = ${source.venueId ?? null},
      photo_asset_ids = ${source.photoAssetIds}::uuid[], moves = ${json(source.moves ?? [])},
      description = ${description}, prompt = ${prompt.slice(0, 2000)}, updated_at = now()
    WHERE id = ${sceneId}`;
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}
