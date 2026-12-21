/**
 * Before a scene is filmed, and continuing a performance.
 *
 *   preflightScene   the director's script loop on one scene (scriptLoop.ts): realism of the movement, the
 *                    gestures and the background, the story, the hook, one filmable moment. It answers with
 *                    what is wrong and a corrected version it has read again. Free. Filming asks for this
 *                    verdict on the server, so no button can skip it.
 *   applyPreflight   writes the corrected version onto the scene (approval kept), ready to film.
 *   filmAsWritten    the artist films their own words; restoreScript puts them back after a correction.
 *   continueFrom     this scene continues the performance of another: the same singer(s), outfit, venue and
 *                    props, lip-synced to its own part of the song, picking up where that scene left off.
 *                    The moves stay editable.
 */
import type { AuthContext } from '../middleware/authenticate.js';
import { json, sql } from '../studio/sql.js';
import type { SceneRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { applyText, keepAsWritten, putBack, readScript } from './scriptReady.js';
import { access, assertStage, load, SCENE_STAGES, touch, view } from './service.js';
import type { ScriptIssue, ScriptScores } from './shotSplit.js';

export interface Preflight {
  /** clear: films as it is; minor / likely-wrong: see the issues. */
  risk: 'clear' | 'minor' | 'likely-wrong';
  issues: ScriptIssue[];
  /** The corrected version, read again by the director (the scene's own text when nothing had to change). */
  description: string;
  prompt: string;
  /** Every separate moment the script asks for (2+: one scene each). */
  moments: string[];
  scores: ScriptScores | null;
  /** How many times the director read it. */
  rounds: number;
  /** The corrected version passed the director's last reading. */
  passed: boolean;
  /** The AI did not answer: nothing is known about this script, and it is not filmed until the artist decides. */
  unavailable: boolean;
  /** It held several moments and is now this many scenes (nothing filmed). */
  splitInto?: number;
}

/**
 * The director's loop on one scene (scriptLoop.ts): read, corrected, read again. Nothing on the scene
 * changes; the verdict is kept with it, and filming asks for it (scriptReady.ts).
 */
export async function preflightScene(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string): Promise<Preflight & { cached: boolean }> {
  await access(auth, workspaceId, false);
  const { scene, ready, unavailable, check, cached, splitInto } = await readScript(workspaceId, projectId, sceneId);
  const worst = check?.scores ? Math.min(check.scores.filmable, check.scores.onStory) : 10;
  return {
    risk: ready ? 'clear' : (check?.moments.length ?? 0) >= 2 || worst < 6 || !check?.suggestion?.passed ? 'likely-wrong' : 'minor',
    issues: ready ? [] : (check?.issues ?? []),
    description: check?.suggestion?.description || scene.description,
    prompt: check?.suggestion?.prompt || scene.prompt || scene.description,
    moments: ready ? [] : (check?.moments ?? []),
    scores: check?.scores ?? null,
    rounds: check?.rounds ?? 0,
    passed: ready || Boolean(check?.suggestion?.passed),
    unavailable,
    cached,
    ...(splitInto ? { splitInto } : {}),
  };
}

/** "Generate as written": these exact words are filmed (the artist's call). */
export async function filmAsWritten(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string) {
  await access(auth, workspaceId, true);
  await keepAsWritten(projectId, sceneId);
  return view(auth, workspaceId, projectId);
}

/** "Put my words back": undoes the director's correction of this script. */
export async function restoreScript(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string) {
  await access(auth, workspaceId, true);
  await putBack(projectId, sceneId);
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

/** Writes the checked rewrite onto the scene (approval kept). */
export async function applyPreflight(auth: AuthContext, workspaceId: string, projectId: string, sceneId: string, input: { description: string; prompt: string }) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, ...SCENE_STAGES);
  await applyText(projectId, sceneId, input);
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
      setting = ${source.setting ? json(source.setting) : null}, ideas = NULL,
      photo_asset_ids = ${source.photoAssetIds}::uuid[], moves = ${json(source.moves ?? [])},
      description = ${description}, prompt = ${prompt.slice(0, 2000)}, updated_at = now()
    WHERE id = ${sceneId}`;
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}
