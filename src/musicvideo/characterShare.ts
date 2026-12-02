/**
 * Character IDs: share a cast member with another user (table mv_character_shares, mig 055).
 *
 *   - Every press of "Character ID" makes a NEW unique code (100 random bits). Only its SHA-256
 *     hash is stored, so the code is shown once and can't be read back from the database.
 *   - A code works ONCE: pasting it claims it atomically (one UPDATE … WHERE redeemed_at IS NULL),
 *     so two people (or two clicks) can never both use it. Unused codes expire after 7 days.
 *   - Pasting clones the character (look, casting sheet, costumes, photos, reference frames) into
 *     the paster's project, with its own copies of every file: ready to use straight away.
 *   - The owner can revoke the clone for 48 hours after it was pasted (it is removed from the
 *     other project); after that the clone belongs to the other project for good.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AuthContext } from '../middleware/authenticate.js';
import { copyObject, deleteObject, deletePrefix, keys, readUrl } from '../services/storage.service.js';
import { resolveExchangeId } from '../exchange/service.js';
import { notify } from '../notices/service.js';
import { json, sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import type { CharacterRow } from './cast.js';
import { access, assertStage, load, loadCharacter, touch, view } from './service.js';

export const REVOKE_WINDOW_HOURS = 48;
const UNUSED_EXPIRY_DAYS = 7;
const PREFIX = 'CHR';
/** No I, O, 0 or 1: nothing to misread when the code is typed. 32 symbols = 5 bits each. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 20;

interface ShareRow {
  id: string;
  codeHash: string;
  hint: string;
  characterId: string | null;
  characterName: string;
  sourceProjectId: string | null;
  sourceWorkspaceId: string;
  createdBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  redeemedAt: Date | null;
  redeemedBy: string | null;
  redeemedWorkspaceId: string | null;
  redeemedProjectId: string | null;
  cloneCharacterId: string | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  /** Sent straight to this user (exchange ID) instead of a code (mig 059). */
  addressedTo: string | null;
  /** Loaded onto an existing character: its look before (mig 056). */
  previousState: PreviousState | null;
}

function newCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let body = '';
  for (const byte of bytes) body += ALPHABET[byte % 32];
  return body;
}
/** Accepts the code however it was pasted: any case, spaces, dashes, with or without the prefix. */
function normalize(input: string): string {
  const clean = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.startsWith(PREFIX) && clean.length === CODE_LENGTH + PREFIX.length ? clean.slice(PREFIX.length) : clean;
}
const hashOf = (body: string): string => createHash('sha256').update(`character-id:${body}`).digest('hex');
const display = (body: string): string => `${PREFIX}-${body.match(/.{1,5}/g)!.join('-')}`;
const revokeUntil = (redeemedAt: Date): Date => new Date(redeemedAt.getTime() + REVOKE_WINDOW_HOURS * 3600_000);

function shareStatus(row: ShareRow): 'waiting' | 'expired' | 'used' | 'revoked' {
  if (row.revokedAt) return 'revoked';
  if (row.redeemedAt) return 'used';
  return row.expiresAt.getTime() < Date.now() ? 'expired' : 'waiting';
}

async function shareView(row: ShareRow & { redeemedByName?: string | null; addressedName?: string | null }) {
  const until = row.redeemedAt ? revokeUntil(row.redeemedAt) : null;
  const status = shareStatus(row);
  return {
    id: row.id,
    hint: row.hint,
    status,
    /** Sent straight to this person by exchange ID (null = a code to pass on). */
    sentTo: row.addressedTo ? (row.addressedName ?? 'someone') : null,
    /** Loaded onto a character they already had (revoking gives it its old look back). */
    loadedOnto: Boolean(row.previousState),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    redeemedAt: row.redeemedAt?.toISOString() ?? null,
    redeemedBy: row.redeemedByName ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    /** Until when the owner can still take the copy back (null when not pasted). */
    revocableUntil: until?.toISOString() ?? null,
    canRevoke: status === 'waiting' || (status === 'used' && until !== null && until.getTime() > Date.now()),
  };
}
export type CharacterShareView = Awaited<ReturnType<typeof shareView>>;

async function sharesOf(characterId: string): Promise<CharacterShareView[]> {
  const rows = await sql<(ShareRow & { redeemedByName: string | null; addressedName: string | null })[]>`
    SELECT s.*, u.display_name AS redeemed_by_name, a.display_name AS addressed_name FROM mv_character_shares s
    LEFT JOIN users u ON u.id = s.redeemed_by LEFT JOIN users a ON a.id = s.addressed_to
    WHERE s.character_id = ${characterId} ORDER BY s.created_at DESC LIMIT 30`;
  return Promise.all(rows.map(shareView));
}

export async function listShares(auth: AuthContext, workspaceId: string, projectId: string, characterId: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  await loadCharacter(projectId, characterId);
  return { shares: await sharesOf(characterId) };
}

/**
 * A NEW single-use character ID for this character (the plain code is returned once, never stored).
 * With `exchangeId` it is sent straight to that person instead: it waits in their hand-overs inbox
 * (no code to pass around) and they load it into one of their projects.
 */
export async function createShare(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, options: { exchangeId?: string | undefined } = {}) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const character = await loadCharacter(projectId, characterId);
  const recipient = options.exchangeId ? await resolveExchangeId(auth, options.exchangeId) : null;
  if (character.likenessUserId) throw AppError.badRequest(`${character.name} is your saved likeness ("This is me"). Your own face is personal and can't be shared by ID.`);
  if (character.sharedFrom) throw AppError.badRequest(`${character.name} was shared with you by someone else, so you can't pass them on.`);
  if (!character.consentAt) throw AppError.badRequest(`Record the permission for ${character.name} first: the copy carries it.`);
  if (character.referenceKeys.length === 0) throw AppError.badRequest(`${character.name} has no look yet. Add photos or press "Create the look" first, so the copy has a face.`);
  const [{ open } = { open: 0 }] = await sql<{ open: number }[]>`
    SELECT count(*)::int AS open FROM mv_character_shares
    WHERE character_id = ${characterId} AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`;
  if (open >= 10) throw AppError.badRequest(`${character.name} already has 10 unused IDs. Revoke some before making another.`);
  if (recipient) {
    const [already] = await sql`
      SELECT 1 FROM mv_character_shares WHERE character_id = ${characterId} AND addressed_to = ${recipient.userId} AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`;
    if (already) throw AppError.conflict(`${character.name} is already waiting in ${recipient.name}’s inbox.`);
  }
  const body = newCode();
  const [share] = await sql<{ id: string }[]>`
    INSERT INTO mv_character_shares (code_hash, hint, character_id, character_name, source_project_id, source_workspace_id, created_by, expires_at, addressed_to)
    VALUES (${hashOf(body)}, ${body.slice(-4)}, ${characterId}, ${character.name.slice(0, 80)}, ${projectId}, ${workspaceId}, ${auth.userId},
      now() + make_interval(days => ${UNUSED_EXPIRY_DAYS}), ${recipient?.userId ?? null})
    RETURNING id`;
  logger.info({ projectId, characterId, userId: auth.userId, sentTo: recipient?.userId }, recipient ? 'character sent by exchange ID' : 'character ID created');
  if (recipient) {
    const [from] = await sql<{ displayName: string }[]>`SELECT display_name FROM users WHERE id = ${auth.userId}`;
    await notify(recipient.userId, {
      kind: 'OFFER_RECEIVED',
      title: `${from?.displayName ?? 'Someone'} sent you a character: ${character.name}`,
      body: 'Load it into one of your music videos (as a new character, or onto one you already wrote). It waits in your hand-overs for 7 days.',
      link: '/dashboard/handovers',
      data: { characterShareId: share!.id },
    });
    return { code: null, sentTo: recipient.name, expiresInDays: UNUSED_EXPIRY_DAYS, revokeWindowHours: REVOKE_WINDOW_HOURS, shares: await sharesOf(characterId) };
  }
  return { code: display(body), sentTo: null, expiresInDays: UNUSED_EXPIRY_DAYS, revokeWindowHours: REVOKE_WINDOW_HOURS, shares: await sharesOf(characterId) };
}

/** Characters sent to me by exchange ID that I haven't loaded yet (hand-overs inbox). */
export async function charactersSentToMe(auth: AuthContext) {
  const rows = await sql<(ShareRow & { fromName: string | null; cover: string | null })[]>`
    SELECT s.*, u.display_name AS from_name,
      (SELECT c.reference_keys[1] FROM mv_characters c WHERE c.id = s.character_id) AS cover
    FROM mv_character_shares s LEFT JOIN users u ON u.id = s.created_by
    WHERE s.addressed_to = ${auth.userId} AND s.redeemed_at IS NULL AND s.revoked_at IS NULL AND s.expires_at > now() AND s.character_id IS NOT NULL
    ORDER BY s.created_at DESC LIMIT 30`;
  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      name: row.characterName,
      from: row.fromName ?? 'Someone',
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      coverUrl: row.cover ? await readUrl(row.cover).catch(() => null) : null,
    })),
  );
}

/** The recipient turns down a character sent to them (it stops working). */
export async function dismissSentCharacter(auth: AuthContext, shareId: string) {
  const [row] = await sql`
    UPDATE mv_character_shares SET revoked_at = now(), revoked_by = ${auth.userId}
    WHERE id = ${shareId} AND addressed_to = ${auth.userId} AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING id`;
  if (!row) throw AppError.notFound('Character');
  return { characters: await charactersSentToMe(auth) };
}

/** Copies one file into the paster's project and returns its new key. */
async function copyInto(from: string, to: string): Promise<string> {
  await copyObject(from, to);
  return to;
}
const extOf = (key: string): string => key.match(/\.[a-z0-9]{2,5}$/i)?.[0]?.toLowerCase() ?? '.jpg';

/** Removes a clone and every file copied for it (revoke, or a failed paste). */
async function removeClone(cloneId: string): Promise<string | null> {
  const [clone] = await sql<(CharacterRow & { workspaceId: string })[]>`
    SELECT c.*, p.workspace_id FROM mv_characters c JOIN studio_projects p ON p.id = c.project_id WHERE c.id = ${cloneId}`;
  if (!clone) return null;
  const assets = clone.mediaAssetIds.length ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ANY(${clone.mediaAssetIds}::uuid[])` : [];
  const photos = await sql<{ imageKey: string | null }[]>`SELECT image_key FROM mv_character_photos WHERE character_id = ${cloneId}`;
  await sql`DELETE FROM mv_characters WHERE id = ${cloneId}`;
  await sql`UPDATE studio_scenes SET character_ids = array_remove(character_ids, ${cloneId}::uuid) WHERE project_id = ${clone.projectId}`;
  for (const asset of assets) {
    await sql`DELETE FROM studio_assets WHERE id = ${asset.id}`;
    await deleteObject(asset.key).catch(() => undefined);
  }
  for (const photo of photos) if (photo.imageKey) await deleteObject(photo.imageKey).catch(() => undefined);
  await deletePrefix(`${keys.studio(clone.workspaceId, clone.projectId)}/characters/${cloneId}/`).catch((error: unknown) =>
    logger.warn({ err: error, cloneId }, 'shared character files not deleted'),
  );
  await touch(clone.projectId);
  return clone.projectId;
}

/** Explains why a code can't be used (after the atomic claim found nothing to claim). */
async function refusal(codeHash: string, projectId: string): Promise<AppError> {
  const [row] = await sql<ShareRow[]>`SELECT * FROM mv_character_shares WHERE code_hash = ${codeHash}`;
  if (!row) return AppError.badRequest('No character has this ID. Check it was copied in full, or ask the owner for a new one.');
  if (row.revokedAt) return AppError.badRequest('The owner revoked this character ID. Ask them for a new one.');
  if (row.redeemedAt) {
    return AppError.badRequest(
      row.redeemedProjectId === projectId
        ? 'This character ID was already pasted into this project. Each ID works once.'
        : 'Someone has already used this character ID. Each ID works once, for one person: ask the owner for a new one.',
    );
  }
  if (!row.characterId) return AppError.badRequest('The owner deleted this character, so the ID no longer works.');
  if (row.sourceProjectId === projectId) return AppError.badRequest('This character is already in this project: the ID is for another project.');
  return AppError.badRequest('This character ID expired before it was used. Ask the owner for a new one.');
}

/** What a character looked like before a shared look was loaded onto it (revoking puts it back). */
interface PreviousState {
  isArtist: boolean;
  attributes: CharacterRow['attributes'];
  costumes: CharacterRow['costumes'];
  profile: string | null;
  prompt: string | null;
  performance: string | null;
  castEngine: string | null;
  consentAt: string | null;
  consentBy: string | null;
  consentIp: string | null;
  approvedAt: string | null;
  mediaAssetIds: string[];
  referenceKeys: string[];
  expressionKeys: string[];
  /** Made by the load (removed on revoke). */
  addedAssetIds: string[];
  folder: string;
}

/** Copies the source's photos (as this project's own assets) and every reference / expression frame into `folder`. */
async function copyLook(source: CharacterRow, workspaceId: string, projectId: string, folder: string) {
  const photos = source.mediaAssetIds.length
    ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ANY(${source.mediaAssetIds}::uuid[]) AND role = 'PHOTO' AND status = 'READY'`
    : [];
  const moved = new Map<string, string>();
  const mediaIds: string[] = [];
  for (const photo of photos.slice(0, 12)) {
    const [asset] = await sql<{ id: string }[]>`
      INSERT INTO studio_assets (project_id, workspace_id, role, key, name, content_type, size, meta, status)
      VALUES (${projectId}, ${workspaceId}, 'PHOTO', '', ${photo.name}, ${photo.contentType}, ${photo.size}, ${json({ ...photo.meta, sharedCharacter: true })}, 'PENDING')
      RETURNING id`;
    mediaIds.push(asset!.id);
    const key = keys.studioAsset(workspaceId, projectId, asset!.id, `shared${extOf(photo.key)}`);
    await copyInto(photo.key, key);
    await sql`UPDATE studio_assets SET key = ${key}, status = 'READY' WHERE id = ${asset!.id}`;
    moved.set(photo.key, key);
  }
  const copyFrames = async (list: string[], label: string): Promise<string[]> => {
    const out: string[] = [];
    for (const [index, key] of list.entries()) {
      const mapped = moved.get(key);
      out.push(mapped ?? (await copyInto(key, `${folder}/${label}-${index}${extOf(key)}`)));
    }
    return out;
  };
  return { mediaIds, referenceKeys: await copyFrames(source.referenceKeys, 'ref'), expressionKeys: await copyFrames(source.expressionKeys ?? [], 'expression') };
}

/** Removes what a load onto an existing character added, and puts its old look back. */
async function restoreTarget(characterId: string, previous: PreviousState): Promise<string | null> {
  const [target] = await sql<{ projectId: string }[]>`SELECT project_id FROM mv_characters WHERE id = ${characterId}`;
  if (!target) return null;
  await sql`
    UPDATE mv_characters SET is_artist = ${previous.isArtist}, attributes = ${json(previous.attributes)}, costumes = ${json(previous.costumes)},
      profile = ${previous.profile}, prompt = ${previous.prompt}, performance = ${previous.performance}, cast_engine = ${previous.castEngine},
      consent_at = ${previous.consentAt}, consent_by = ${previous.consentBy}, consent_ip = ${previous.consentIp}, approved_at = ${previous.approvedAt},
      media_asset_ids = ${previous.mediaAssetIds}::uuid[], reference_keys = ${previous.referenceKeys}::text[], expression_keys = ${previous.expressionKeys}::text[],
      shared_from = NULL, updated_at = now()
    WHERE id = ${characterId}`;
  if (previous.addedAssetIds.length) {
    const added = await sql<{ key: string }[]>`DELETE FROM studio_assets WHERE id = ANY(${previous.addedAssetIds}::uuid[]) RETURNING key`;
    for (const asset of added) if (asset.key) await deleteObject(asset.key).catch(() => undefined);
  }
  await deletePrefix(`${previous.folder}/`).catch((error: unknown) => logger.warn({ err: error, characterId }, 'loaded character files not deleted'));
  await touch(target.projectId);
  return target.projectId;
}

/**
 * Load a shared character into this project: by its character ID (code) or, when it was sent to
 * you by exchange ID, from your inbox (shareId). It checks no one has used it, claims it
 * (atomically, once), then either clones it as a NEW character, or (targetCharacterId) puts its
 * look onto a character you already wrote into scenes: that character keeps its id, name, role and
 * every scene it is in, and takes the shared look (its old look is kept, so a revoke puts it back).
 * Either way the copy has its own files and is fully editable.
 */
export async function redeemShare(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  input: { code?: string | undefined; shareId?: string | undefined; targetCharacterId?: string | undefined },
) {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  assertStage(mv, 'CHARACTERS');
  const target = input.targetCharacterId ? await loadCharacter(projectId, input.targetCharacterId) : null;
  if (target?.likenessUserId) throw AppError.badRequest(`${target.name} is a saved likeness (“This is me”). Turn that off on ${target.name} first, or load the character as a new one.`);
  if (target?.sharedFrom) {
    const [open] = await sql`SELECT 1 FROM mv_character_shares WHERE id = ${target.sharedFrom} AND revoked_at IS NULL AND redeemed_at > now() - make_interval(hours => ${REVOKE_WINDOW_HOURS})`;
    if (open) throw AppError.badRequest(`${target.name} was itself shared with you and can still be taken back by its owner: load the new character as a new one instead.`);
  }
  const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM mv_characters WHERE project_id = ${projectId}`;
  if (!target && count >= 24) throw AppError.badRequest('A music video can have up to 24 characters: remove one first, or load it onto a character you already have.');

  // The claim: only one load can ever flip redeemed_at from NULL, however many arrive at once.
  let codeHash: string | null = null;
  let share: ShareRow | undefined;
  if (input.shareId) {
    [share] = await sql<ShareRow[]>`
      UPDATE mv_character_shares SET redeemed_at = now(), redeemed_by = ${auth.userId}, redeemed_workspace_id = ${workspaceId}, redeemed_project_id = ${projectId}
      WHERE id = ${input.shareId} AND addressed_to = ${auth.userId} AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        AND character_id IS NOT NULL AND source_project_id IS DISTINCT FROM ${projectId}
      RETURNING *`;
    if (!share) throw AppError.badRequest('This character can no longer be loaded: it was already used, taken back by its owner, or it expired.');
  } else {
    const body = normalize(input.code ?? '');
    if (body.length !== CODE_LENGTH) throw AppError.badRequest(`A character ID looks like ${PREFIX}-XXXXX-XXXXX-XXXXX-XXXXX. Paste the whole ID.`);
    codeHash = hashOf(body);
    [share] = await sql<ShareRow[]>`
      UPDATE mv_character_shares SET redeemed_at = now(), redeemed_by = ${auth.userId}, redeemed_workspace_id = ${workspaceId}, redeemed_project_id = ${projectId}
      WHERE code_hash = ${codeHash} AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        AND character_id IS NOT NULL AND source_project_id IS DISTINCT FROM ${projectId}
        AND (addressed_to IS NULL OR addressed_to = ${auth.userId})
      RETURNING *`;
    if (!share) throw await refusal(codeHash, projectId);
  }
  const claimed = share;

  let cloneId: string | null = null;
  let previous: PreviousState | null = null;
  try {
    const [source] = await sql<(CharacterRow & { workspaceId: string })[]>`
      SELECT c.*, p.workspace_id FROM mv_characters c JOIN studio_projects p ON p.id = c.project_id WHERE c.id = ${claimed.characterId}`;
    if (!source) throw AppError.badRequest('The owner deleted this character, so it can no longer be loaded.');
    if (target) {
      // Onto an existing character: remember its look first, then take the shared one.
      const folder = `${keys.studio(workspaceId, projectId)}/characters/${target.id}/shared-${claimed.id.slice(0, 8)}`;
      previous = {
        isArtist: target.isArtist,
        attributes: target.attributes,
        costumes: target.costumes,
        profile: target.profile,
        prompt: target.prompt,
        performance: target.performance ?? null,
        castEngine: target.castEngine,
        consentAt: target.consentAt?.toISOString() ?? null,
        consentBy: target.consentBy,
        consentIp: target.consentIp,
        approvedAt: target.approvedAt?.toISOString() ?? null,
        mediaAssetIds: target.mediaAssetIds,
        referenceKeys: target.referenceKeys,
        expressionKeys: target.expressionKeys ?? [],
        addedAssetIds: [],
        folder,
      };
      await sql`UPDATE mv_character_shares SET previous_state = ${json(previous)} WHERE id = ${claimed.id}`;
      const look = await copyLook(source, workspaceId, projectId, folder);
      previous.addedAssetIds = look.mediaIds;
      await sql`UPDATE mv_character_shares SET previous_state = ${json(previous)} WHERE id = ${claimed.id}`;
      await sql`
        UPDATE mv_characters SET attributes = ${json(source.attributes)}, costumes = ${json(source.costumes)}, profile = ${source.profile}, prompt = ${source.prompt},
          performance = ${source.performance ?? null}, cast_engine = ${source.castEngine}, consent_at = ${source.consentAt}, consent_by = ${source.consentBy},
          consent_ip = 'shared character ID', approved_at = ${source.approvedAt}, media_asset_ids = ${look.mediaIds}::uuid[],
          reference_keys = ${look.referenceKeys}::text[], expression_keys = ${look.expressionKeys}::text[], shared_from = ${claimed.id}, updated_at = now()
        WHERE id = ${target.id}`;
      cloneId = target.id;
    } else {
      const [clone] = await sql<{ id: string }[]>`
        INSERT INTO mv_characters (project_id, position, role, name, is_artist, attributes, costumes, profile, prompt, performance, cast_engine,
          consent_at, consent_by, consent_ip, approved_at, shared_from)
        VALUES (${projectId}, ${count}, ${source.role}, ${source.name}, ${source.isArtist}, ${json(source.attributes)}, ${json(source.costumes)},
          ${source.profile}, ${source.prompt}, ${source.performance ?? null}, ${source.castEngine},
          ${source.consentAt}, ${source.consentBy}, 'shared character ID', ${source.approvedAt}, ${claimed.id})
        RETURNING id`;
      cloneId = clone!.id;
      const look = await copyLook(source, workspaceId, projectId, `${keys.studio(workspaceId, projectId)}/characters/${cloneId}`);
      await sql`
        UPDATE mv_characters SET media_asset_ids = ${look.mediaIds}::uuid[], reference_keys = ${look.referenceKeys}::text[], expression_keys = ${look.expressionKeys}::text[], updated_at = now()
        WHERE id = ${cloneId}`;
    }
    const [linked] = await sql<{ id: string }[]>`UPDATE mv_character_shares SET clone_character_id = ${cloneId} WHERE id = ${claimed.id} AND revoked_at IS NULL RETURNING id`;
    if (!linked) throw AppError.badRequest('The owner took this character back while it was being copied.');
  } catch (error) {
    // Nothing half-made is left behind, and the ID (or the inbox entry) works again to retry.
    if (previous && target) await restoreTarget(target.id, previous).catch(() => undefined);
    else if (cloneId) await removeClone(cloneId).catch(() => undefined);
    await sql`
      UPDATE mv_character_shares SET redeemed_at = NULL, redeemed_by = NULL, redeemed_workspace_id = NULL, redeemed_project_id = NULL, clone_character_id = NULL, previous_state = NULL
      WHERE id = ${claimed.id} AND revoked_at IS NULL`;
    logger.error({ err: error, shareId: claimed.id }, 'character load failed');
    throw error instanceof AppError ? error : AppError.badRequest('Copying the character failed. Nothing was used up: try again.');
  }
  await touch(projectId);
  logger.info({ projectId, shareId: claimed.id, userId: auth.userId, onto: target?.id }, 'shared character loaded');
  return {
    name: claimed.characterName,
    onto: target?.name ?? null,
    revocableUntil: revokeUntil(new Date()).toISOString(),
    project: await view(auth, workspaceId, projectId),
  };
}

/**
 * The owner takes a character ID back: an unused ID simply stops working; a pasted one is removed
 * from the other project, but only within 48 hours of the paste.
 */
export async function revokeShare(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, shareId: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  await loadCharacter(projectId, characterId);
  const [share] = await sql<ShareRow[]>`SELECT * FROM mv_character_shares WHERE id = ${shareId} AND character_id = ${characterId} AND source_workspace_id = ${workspaceId}`;
  if (!share) throw AppError.notFound('Character ID');
  if (share.revokedAt) throw AppError.badRequest('This character ID is already revoked.');
  if (share.redeemedAt && revokeUntil(share.redeemedAt).getTime() <= Date.now()) {
    throw AppError.badRequest(`The ${REVOKE_WINDOW_HOURS}-hour window to revoke closed on ${revokeUntil(share.redeemedAt).toUTCString()}: the copy now belongs to the other project.`);
  }
  // Claim the revoke first so a paste racing it can't slip through.
  const [claimed] = await sql<ShareRow[]>`
    UPDATE mv_character_shares SET revoked_at = now(), revoked_by = ${auth.userId}
    WHERE id = ${shareId} AND revoked_at IS NULL
      AND (redeemed_at IS NULL OR redeemed_at > now() - make_interval(hours => ${REVOKE_WINDOW_HOURS}))
    RETURNING *`;
  if (!claimed) throw AppError.badRequest('This character ID can no longer be revoked.');
  // Loaded onto a character they already had: that character gets its old look back (it stays in their scenes).
  if (claimed.cloneCharacterId && claimed.previousState) await restoreTarget(claimed.cloneCharacterId, claimed.previousState);
  else if (claimed.cloneCharacterId) await removeClone(claimed.cloneCharacterId);
  logger.info({ shareId, userId: auth.userId, pasted: Boolean(claimed.redeemedAt) }, 'character ID revoked');
  return { shares: await sharesOf(characterId) };
}

/** For the paster's view: who shared this character and until when they can take it back. */
export async function sharedFromView(shareId: string | null | undefined) {
  if (!shareId) return null;
  const [row] = await sql<(ShareRow & { ownerName: string | null })[]>`
    SELECT s.*, u.display_name AS owner_name FROM mv_character_shares s LEFT JOIN users u ON u.id = s.created_by WHERE s.id = ${shareId}`;
  if (!row?.redeemedAt) return null;
  const until = revokeUntil(row.redeemedAt);
  return { by: row.ownerName, at: row.redeemedAt.toISOString(), revocableUntil: until.getTime() > Date.now() ? until.toISOString() : null };
}
