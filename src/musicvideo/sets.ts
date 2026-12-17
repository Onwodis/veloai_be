/**
 * Venues & props (music video, the optional VENUES stage after CHARACTERS; mig 077 mv_sets).
 *
 *   venue   a place the video is shot at: a name, how it looks, a picture. A scene picks it (its
 *           venue_id); the picture becomes the scene's location reference and its description the venue
 *           line, so every scene there is the same place.
 *   prop    an object that matters (a car, a ring, a guitar): a name, how it looks, a picture. Scripts
 *           name it with @Name; the shot then carries its description word for word.
 *
 * A picture is made from the description (one image, charged like a character photo) or the creator
 * uploads their own photo (always preferred: a real place keeps the video real). The creator approves
 * each one; approval is a sign-off, nothing waits on it.
 *
 * A made picture is a design of the set, never a frame of the film: when it is the location reference
 * the first frame takes its layout, architecture, props and colours, and renders the shot as a real
 * photograph (studio/takes.ts keyframeGuide `design`).
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthContext } from '../middleware/authenticate.js';
import { keys, readUrl, uploadFile } from '../services/storage.service.js';
import { releaseSystem, reserveTokens, settleSystem } from '../services/token.service.js';
import { assertStorage } from '../storage/service.js';
import { ASPECTS } from '../studio/cinema.js';
import * as fal from '../studio/fal.js';
import { downloadUrl } from '../studio/files.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { ENGINE_NAME } from '../utils/engineName.js';
import { access, assertStage, load, touch, view } from './service.js';
import { setRows, type SetKind, type SetRow } from './setPick.js';

export { mentioned, setRows, setsForScene, type SetKind, type SetRow } from './setPick.js';

const MAX_PER_KIND = 24;

/** As the project view shows them (picture address included). */
export async function setViews(projectId: string, assetKey: (id: string) => string | undefined) {
  const rows = await setRows(projectId);
  return Promise.all(
    rows.map(async (row) => {
      const key = row.photoAssetId ? assetKey(row.photoAssetId) : undefined;
      return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        description: row.description,
        photoAssetId: row.photoAssetId,
        photoUrl: key ? await readUrl(key) : null,
        generated: row.generated,
        approvedAt: row.approvedAt?.toISOString() ?? null,
      };
    }),
  );
}

async function setOf(projectId: string, setId: string): Promise<SetRow> {
  const [row] = await sql<SetRow[]>`SELECT * FROM mv_sets WHERE id = ${setId} AND project_id = ${projectId}`;
  if (!row) throw AppError.notFound('Venue or prop');
  return row;
}

async function editable(auth: AuthContext, workspaceId: string, projectId: string) {
  await access(auth, workspaceId, true);
  const loaded = await load(workspaceId, projectId);
  assertStage(loaded.mv, 'VENUES');
  return loaded;
}

export async function createSet(auth: AuthContext, workspaceId: string, projectId: string, input: { kind: SetKind; name: string; description: string }) {
  await editable(auth, workspaceId, projectId);
  const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM mv_sets WHERE project_id = ${projectId} AND kind = ${input.kind}`;
  if (count >= MAX_PER_KIND) throw AppError.badRequest(`Up to ${MAX_PER_KIND} ${input.kind === 'VENUE' ? 'venues' : 'props'} per video.`);
  const taken = await sql`SELECT 1 FROM mv_sets WHERE project_id = ${projectId} AND lower(name) = lower(${input.name})`;
  if (taken.length) throw AppError.badRequest(`“${input.name}” is already a venue or prop of this video: give it another name.`);
  await sql`
    INSERT INTO mv_sets (project_id, workspace_id, kind, position, name, description)
    VALUES (${projectId}, ${workspaceId}, ${input.kind}, ${count}, ${input.name}, ${input.description})`;
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

export async function updateSet(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  setId: string,
  input: { name?: string | undefined; description?: string | undefined; photoAssetId?: string | null | undefined; approved?: boolean | undefined },
) {
  await editable(auth, workspaceId, projectId);
  const row = await setOf(projectId, setId);
  if (input.name && input.name.toLowerCase() !== row.name.toLowerCase()) {
    const taken = await sql`SELECT 1 FROM mv_sets WHERE project_id = ${projectId} AND lower(name) = lower(${input.name}) AND id <> ${setId}`;
    if (taken.length) throw AppError.badRequest(`“${input.name}” is already a venue or prop of this video.`);
  }
  if (input.photoAssetId) {
    const [asset] = await sql`SELECT 1 FROM studio_assets WHERE id = ${input.photoAssetId} AND project_id = ${projectId} AND role = 'PHOTO'`;
    if (!asset) throw AppError.badRequest('That photo is not one of this video’s uploads.');
  }
  // A new picture or a new description needs a new sign-off.
  const changed = (input.description !== undefined && input.description !== row.description) || input.photoAssetId !== undefined;
  await sql`
    UPDATE mv_sets SET
      name = ${input.name ?? row.name},
      description = ${input.description ?? row.description},
      photo_asset_id = ${input.photoAssetId !== undefined ? input.photoAssetId : row.photoAssetId},
      generated = ${input.photoAssetId !== undefined ? false : row.generated},
      approved_at = ${input.approved === true ? new Date() : input.approved === false || changed ? null : row.approvedAt},
      updated_at = now()
    WHERE id = ${setId}`;
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

export async function deleteSet(auth: AuthContext, workspaceId: string, projectId: string, setId: string) {
  await editable(auth, workspaceId, projectId);
  await setOf(projectId, setId);
  // Scenes at this venue keep their written location; they just lose the link (ON DELETE SET NULL).
  await sql`DELETE FROM mv_sets WHERE id = ${setId}`;
  await touch(projectId);
  return view(auth, workspaceId, projectId);
}

/** Makes the picture from the description: a real-looking location photo, or a product-style photo of a prop. */
export async function generateSetPicture(auth: AuthContext, workspaceId: string, projectId: string, setId: string, input: { dryRun: boolean }) {
  const { project, mv } = await editable(auth, workspaceId, projectId);
  const row = await setOf(projectId, setId);
  const settings = await getStudioSettings();
  const tokens = settings.costs.image;
  if (input.dryRun) return { estimate: { tokens }, project: null };
  if (row.description.trim().length < 12) throw AppError.badRequest(`Describe ${row.name} first (what it is, materials, colours, light): the picture is made from it.`);
  if (!fal.falConfigured() || !settings.models.textToImage.enabled) throw new AppError(503, 'INTERNAL_ERROR', `Pictures are not switched on yet (the ${ENGINE_NAME} is not connected).`);
  await assertStorage(auth, 4 * 1024 * 1024, 'the picture');
  const world = mv.vision.trim().slice(0, 240);
  const prompt =
    row.kind === 'VENUE'
      ? `A real, photographed location for a high-budget music video: ${row.name}. ${row.description.trim()}. ` +
        `Wide establishing view of the set, no people in it, breathtaking yet physically real production design, rich materials and textures, motivated practical light, depth from foreground to background, shot on a cinema camera, true colour. ${world ? `The video's world: ${world}. ` : ''}No text, no logos, no watermark.`
      : `A real product photograph of ${row.name}: ${row.description.trim()}. Centred on a plain softly lit background, real materials and finish, true colour, sharp detail, shot on a cinema camera. No people, no text, no logos.`;
  const { reservation } = await reserveTokens(auth, workspaceId, 'MV_CASTING', tokens, { projectId, setId, kind: row.kind });
  const dir = await mkdtemp(join(tmpdir(), 'mv-set-'));
  try {
    const result = await fal.wait<Record<string, unknown>>(
      await fal.submit(settings.models.textToImage.endpoint, { ...settings.models.textToImage.extra, prompt, aspect_ratio: row.kind === 'VENUE' ? ASPECTS[project.aspect].model : '1:1' }),
      { timeoutMs: 5 * 60_000 },
    );
    const flags = result['has_nsfw_concepts'];
    if (Array.isArray(flags) && flags.some(Boolean)) throw AppError.badRequest('The image model refused this description: describe it in plainer words and try again. Nothing was charged.');
    const file = join(dir, 'set.png');
    await downloadUrl(fal.outputUrl(result, 'image'), file);
    const [asset] = await sql<{ id: string }[]>`
      INSERT INTO studio_assets (project_id, workspace_id, role, key, name, content_type, size, meta, status)
      VALUES (${projectId}, ${workspaceId}, 'PHOTO', '', ${`${row.name} (${row.kind === 'VENUE' ? 'venue' : 'prop'}, created).png`.slice(0, 200)}, 'image/png', ${(await stat(file)).size},
        ${json({ subject: false, generated: true, caption: `${row.name}, made from its description` })}, 'PENDING') RETURNING id`;
    const key = keys.studioAsset(workspaceId, projectId, asset!.id, `set-${randomUUID().slice(0, 8)}.png`);
    await uploadFile(key, file, 'image/png');
    await sql`UPDATE studio_assets SET key = ${key}, status = 'READY' WHERE id = ${asset!.id}`;
    await sql`UPDATE mv_sets SET photo_asset_id = ${asset!.id}, generated = true, approved_at = NULL, updated_at = now() WHERE id = ${setId}`;
    await settleSystem(reservation.id, workspaceId, tokens, `Music video · ${project.title.slice(0, 50)}: picture of ${row.name}`);
    if (!reservation.unmetered) await sql`UPDATE studio_projects SET tokens_charged = tokens_charged + ${tokens} WHERE id = ${projectId}`;
  } catch (error) {
    await releaseSystem(reservation.id, workspaceId).catch(() => undefined);
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  await touch(projectId);
  return { estimate: { tokens }, project: await view(auth, workspaceId, projectId) };
}
