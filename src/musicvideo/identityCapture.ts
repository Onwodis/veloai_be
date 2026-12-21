/**
 * Face photo links: real, sharp photos of a cast member's face from every side, real emotions and
 * their body frame, taken on their own phone and checked one by one.
 *
 * The creator emails the person a link (no account). The page directs them shot by shot: straight on,
 * turned left and right, side on (optional), chin up and down, a set of real emotions (smile, laugh,
 * hurt, fierce, surprised, a big sung note, eyes closed) and two body framings (head and shoulders,
 * waist up). The page reads the face live and takes the photo itself, as a still photo (never cut from a
 * compressed video), when the head is where it was asked and the picture is sharp; the person can
 * also press the shutter.
 *
 * Every photo is checked as soon as it arrives: one person, sharp, lit, a straight camera photo (no
 * beauty filter, smoothing, face reshaping or effect), nothing over the face, what was asked, and the
 * same person as their straight-on photo. A photo that fails is taken again on the spot, with the reason.
 *
 * When every shot has passed, the character gets them (mv_characters.identity): straight on, each side
 * and waist up lead the identity references (the first is the video model's frontal image) and the
 * emotions join the expression stills; the casting sheet is rewritten from them (face and build). The
 * creator can unapprove (what the character had goes back) or approve again at any time.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { probe } from '../media/ffmpeg.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { sendMail } from '../services/mail/mail.service.js';
import { identityDoneMail, identityInviteMail } from '../services/mail/templates.js';
import { copyObject, deleteObject, deletePrefix, downloadToFile, headObject, keys, presignPut, readUrl } from '../services/storage.service.js';
import { parse, photoBlock } from '../studio/director.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import type { CharacterRow } from './cast.js';
import { castCharacter } from './director.js';
import { isIdentityKey, withIdentity, withIdentityExpressions, type CharacterIdentity, type IdentityStill } from './identityKeys.js';
import { access, charged, load, loadCharacter, PROFILE_MAX, PROMPT_MAX } from './service.js';

/** How long a link stays open: the whole session takes about 5 minutes. */
export const IDENTITY_MINUTES = 60;
/** Photos sent on one link (each shot can be taken again a few times). */
const UPLOAD_GRANTS = 90;
const PHOTO_MAX = 15 * 1024 ** 2;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** A photo smaller than this on its short side holds too little face to be a reference. */
const MIN_SHORT_SIDE = 480;

/* ------------------------------------------------------------------ the shots */

export type ShotGroup = 'ANGLE' | 'EMOTION' | 'BODY';

export interface IdentityShot {
  id: string;
  group: ShotGroup;
  label: string;
  /** What the person is told (the page reads it out on screen). */
  say: string;
  /** What the director checks the photo shows. */
  check: string;
  optional?: boolean;
}

/** The session, in order: the straight-on photo first (every other one is checked against it). */
export const SHOTS: IdentityShot[] = [
  { id: 'front', group: 'ANGLE', label: 'Straight on', say: 'Look straight into the lens. Relaxed face, mouth closed, chin level.', check: 'the face straight on to the camera, relaxed and neutral, mouth closed, eyes open on the lens' },
  { id: 'left', group: 'ANGLE', label: 'Turned left', say: 'Slowly turn your head to your left until the guide turns green. Your eyes go the same way as your nose.', check: 'the head turned about a third of the way to one side (a three-quarter view), both eyes still visible' },
  { id: 'right', group: 'ANGLE', label: 'Turned right', say: 'Now the other way: slowly turn your head to your right until the guide turns green.', check: 'the head turned about a third of the way to the other side (a three-quarter view), both eyes still visible' },
  { id: 'side-left', group: 'ANGLE', label: 'Side on, left', say: 'Keep turning left until the camera sees your profile, side on. Hold still.', check: 'the face side on (a profile, or close to it)', optional: true },
  { id: 'side-right', group: 'ANGLE', label: 'Side on, right', say: 'Now the other side: turn right until the camera sees your profile. Hold still.', check: 'the face side on (a profile, or close to it) from the other side', optional: true },
  { id: 'up', group: 'ANGLE', label: 'Chin up', say: 'Face the lens and lift your chin a little. Eyes stay on the lens.', check: 'the face toward the camera with the chin lifted a little' },
  { id: 'down', group: 'ANGLE', label: 'Chin down', say: 'Lower your chin a little and look up into the lens.', check: 'the face toward the camera with the chin lowered a little, eyes up to the lens' },
  { id: 'smile', group: 'EMOTION', label: 'Warm smile', say: 'A real, warm smile: the way you smile at someone you love.', check: 'a natural, warm smile' },
  { id: 'laugh', group: 'EMOTION', label: 'Laughing', say: 'Laugh for real: think of the funniest thing that happened to you.', check: 'a real laugh (mouth open, eyes creased)' },
  { id: 'sad', group: 'EMOTION', label: 'Hurt', say: 'Think of something that hurts. Let it show in your eyes and brows, mouth relaxed.', check: 'a hurt or sad expression (brows drawn up, eyes heavy), not smiling' },
  { id: 'fierce', group: 'EMOTION', label: 'Fierce', say: 'Fierce and focused: brows down, eyes locked on the lens, jaw set.', check: 'a fierce, intense expression (brows down, a hard stare)' },
  { id: 'surprised', group: 'EMOTION', label: 'Surprised', say: 'Surprised: brows up, eyes wide, mouth a little open.', check: 'a surprised expression (brows raised, eyes wide, mouth a little open)' },
  { id: 'belt', group: 'EMOTION', label: 'Big note', say: 'Sing a big, held note, "aaah", mouth wide open, the way you do on stage.', check: 'singing a big held note: mouth wide open, real effort in the face' },
  { id: 'eyes-closed', group: 'EMOTION', label: 'Lost in it', say: 'Close your eyes and feel the music. Face soft.', check: 'eyes closed, a soft face lost in the music' },
  { id: 'shoulders', group: 'BODY', label: 'Head and shoulders', say: 'Hold the phone at arm’s length: your head, shoulders and chest in frame. Look at the lens.', check: 'head, shoulders and chest in frame, facing the camera' },
  { id: 'waist', group: 'BODY', label: 'Waist up', say: 'Prop the phone up about 1.5 m away at chest height and step back: you from the waist up, standing straight, arms relaxed at your sides.', check: 'the person from the waist up (or more), standing straight, arms relaxed, facing the camera: shows their build and proportions' },
];
const SHOT_IDS = SHOTS.map((shot) => shot.id) as [string, ...string[]];
const shotById = new Map(SHOTS.map((shot) => [shot.id, shot]));

/* ------------------------------------------------------------------ types */

/** What the page measured when it took the photo (MediaPipe on the phone). */
export const measuresSchema = z.strictObject({
  yaw: z.number().min(-180).max(180),
  pitch: z.number().min(-180).max(180),
  roll: z.number().min(-180).max(180),
  smile: z.number().min(0).max(1),
  open: z.number().min(0).max(1),
  brow: z.number().min(0).max(1),
  frown: z.number().min(0).max(1),
  blink: z.number().min(0).max(1),
  /** The face's width as a share of the photo's width. */
  faceWidth: z.number().min(0).max(1),
  /** Detail in the face (higher is sharper), from the page's own measure. */
  sharpness: z.number().min(0).max(100_000),
  /** The page could not read the face and the person pressed the shutter. */
  manual: z.boolean().default(false),
});
type Measures = z.infer<typeof measuresSchema>;

interface ShotState {
  status: 'CHECKING' | 'OK' | 'REDO';
  key: string;
  at: string;
  attempts: number;
  width?: number;
  height?: number;
  measures?: Measures;
  /** For the person: what to change (REDO). */
  coach?: string;
  /** The director's short read of the photo. */
  note?: string;
  checkedAt?: string;
}

type Status = 'OPEN' | 'APPROVED' | 'EXPIRED' | 'CANCELED';

interface Applied {
  referenceKeys: string[];
  expressionKeys: string[];
  identity: CharacterIdentity | null;
}

interface IdentityRow {
  id: string;
  projectId: string;
  workspaceId: string;
  characterId: string;
  createdBy: string;
  personName: string;
  personEmail: string;
  message: string;
  status: Status;
  token: string | null;
  previousTokens: string[];
  expiresAt: Date | null;
  rounds: number;
  uploadGrants: number;
  shots: Record<string, ShotState>;
  applied: Applied | null;
  consentAt: Date | null;
  consentName: string | null;
  ownerVerdict: 'APPROVED' | 'UNAPPROVED' | null;
  ownerAt: Date | null;
  approvedAt: Date | null;
  createdAt: Date;
}

/* ------------------------------------------------------------------ schemas */

export const identityStartSchema = z.strictObject({
  personName: z.string().trim().min(2).max(120),
  /** Optional: without one the link is only shown to copy and share (WhatsApp, a text). */
  personEmail: z.union([z.email().max(200), z.literal('')]).default(''),
  message: z.string().trim().max(600).default(''),
});
export const identityConsentSchema = z.strictObject({ name: z.string().trim().min(2).max(120) });
export const identityUploadSchema = z.strictObject({ contentType: z.string().trim().min(1).max(100), size: z.number().int().positive() });
export const identityDoneSchema = z.strictObject({ key: z.string().min(1).max(600), measures: measuresSchema });
export const identityDecideSchema = z.strictObject({ action: z.enum(['approve', 'unapprove']) });
export const identityEmailSchema = z.strictObject({ email: z.email().max(200) });
export const shotIdSchema = z.enum(SHOT_IDS);

const CheckSchema = z.object({
  onePerson: z.boolean().describe('Exactly one person is in the photo'),
  sharp: z.boolean().describe('The face is in focus and sharp: no motion blur, no heavy noise, skin texture visible'),
  lit: z.boolean().describe('The face is lit evenly enough to see its features (not backlit into a silhouette, not dark, not blown out)'),
  natural: z
    .boolean()
    .describe('A straight camera photo of a real person: no beauty filter, skin smoothing, face slimming or reshaping, AR effect, sticker, cartoon or heavy edit'),
  unobstructed: z.boolean().describe('Nothing covers the face: no hand, phone, mask, sunglasses, deep hat shadow or hair over the eyes'),
  matches: z.boolean().describe('The photo shows what was asked (the pose, expression or framing given)'),
  samePerson: z.boolean().describe('The same person as the straight-on reference photo (true when no reference is given)'),
  note: z.string().describe('One short line on what the photo shows (pose, expression, framing), for the creator. Never comment on looks.'),
  coach: z.string().describe('When anything above is false: one or two friendly, specific sentences telling the person what to change. Empty when the photo is good.'),
});

/* ------------------------------------------------------------------ helpers */

const linkUrl = (token: string): string => `${env.WEB_APP_URL}/face-photos/${token}`;
const folder = (row: Pick<IdentityRow, 'workspaceId' | 'projectId' | 'id'>): string => `${keys.studio(row.workspaceId, row.projectId)}/identity-captures/${row.id}/`;
/** Where approved photos are kept for the character (outlives the link's own folder). */
const stillKey = (row: Pick<IdentityRow, 'workspaceId' | 'projectId' | 'characterId' | 'id'>, shot: string): string =>
  `${keys.studio(row.workspaceId, row.projectId)}/characters/${row.characterId}/identity/${row.id}-${shot}.jpg`;
const stillPrefix = (row: Pick<IdentityRow, 'workspaceId' | 'projectId' | 'characterId' | 'id'>): string => `${keys.studio(row.workspaceId, row.projectId)}/characters/${row.characterId}/identity/${row.id}-`;
const newToken = (): string => randomBytes(24).toString('base64url');
const isOpen = (row: IdentityRow): boolean => row.status === 'OPEN' && Boolean(row.token) && Boolean(row.expiresAt && row.expiresAt.getTime() > Date.now());
const required = SHOTS.filter((shot) => !shot.optional);
/** Every shot a session still needs (optional ones only when they were started and not passed). */
const missingShots = (row: Pick<IdentityRow, 'shots'>): IdentityShot[] => required.filter((shot) => row.shots[shot.id]?.status !== 'OK');

const running = new Set<string>();
function background(id: string, job: () => Promise<void>): void {
  if (running.has(id)) return;
  running.add(id);
  void job()
    .catch((error: unknown) => logger.warn({ err: error, id }, 'face photo job failed'))
    .finally(() => running.delete(id));
}

async function byId(id: string): Promise<IdentityRow> {
  const [row] = await sql<IdentityRow[]>`SELECT * FROM mv_identity_captures WHERE id = ${id}`;
  if (!row) throw AppError.notFound('Face photo link');
  return row;
}

async function owned(projectId: string, id: string): Promise<IdentityRow> {
  const row = await byId(id);
  if (row.projectId !== projectId) throw AppError.notFound('Face photo link');
  return row;
}

async function setShot(id: string, shot: string, state: ShotState): Promise<void> {
  await sql`UPDATE mv_identity_captures SET shots = jsonb_set(shots, ${[shot]}::text[], ${json(state)}), updated_at = now() WHERE id = ${id}`;
}

async function invite(row: IdentityRow, token: string): Promise<void> {
  // No email given: the creator copies or shares the link themselves.
  if (!row.personEmail) return;
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { displayName: true } });
  await sendMail(
    row.personEmail,
    identityInviteMail({
      person: row.personName,
      from: owner?.displayName ?? env.APP_NAME,
      project: project?.title ?? 'your music video',
      minutes: IDENTITY_MINUTES,
      shots: required.length,
      message: row.message || undefined,
      url: linkUrl(token),
    }),
  );
}

/* ------------------------------------------------------------------ the creator */

async function ownerView(row: IdentityRow, character: Pick<CharacterRow, 'id'> & { identity?: CharacterIdentity | null }) {
  const status: Status = row.status === 'OPEN' && !isOpen(row) ? 'EXPIRED' : row.status;
  return {
    id: row.id,
    characterId: row.characterId,
    personName: row.personName,
    personEmail: row.personEmail,
    status,
    url: status === 'OPEN' && row.token ? linkUrl(row.token) : null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    consentAt: row.consentAt?.toISOString() ?? null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    ownerVerdict: row.ownerVerdict,
    inUse: character.identity?.captureId === row.id,
    passed: SHOTS.filter((shot) => row.shots[shot.id]?.status === 'OK').length,
    needed: required.length,
    shots: await Promise.all(
      SHOTS.map(async (shot) => {
        const take = row.shots[shot.id];
        return {
          id: shot.id,
          group: shot.group,
          label: shot.label,
          optional: Boolean(shot.optional),
          status: take?.status ?? null,
          coach: take?.status === 'REDO' ? (take.coach ?? null) : null,
          note: take?.note ?? null,
          attempts: take?.attempts ?? 0,
          photo: take?.key ? await readUrl(take.key) : null,
        };
      }),
    ),
  };
}
export type IdentityCaptureView = Awaited<ReturnType<typeof ownerView>>;

/** The latest face photo link of every character in the project. */
export async function listIdentityCaptures(auth: AuthContext, workspaceId: string, projectId: string): Promise<IdentityCaptureView[]> {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const rows = await sql<IdentityRow[]>`
    SELECT DISTINCT ON (character_id) * FROM mv_identity_captures WHERE project_id = ${projectId} AND status <> 'CANCELED' ORDER BY character_id, created_at DESC`;
  if (!rows.length) return [];
  const characters = await sql<{ id: string; identity: CharacterIdentity | null }[]>`SELECT id, identity FROM mv_characters WHERE id = ANY(${rows.map((row) => row.characterId)}::uuid[])`;
  const byCharacter = new Map(characters.map((character) => [character.id, character]));
  for (const row of rows) resumeIdentityChecks(row);
  return Promise.all(rows.map((row) => ownerView(row, byCharacter.get(row.characterId) ?? { id: row.characterId, identity: null })));
}

/** Emails the person a face photo link (an earlier link still out for them is closed). */
export async function startIdentityCapture(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, input: z.infer<typeof identityStartSchema>) {
  await access(auth, workspaceId, true);
  const { project } = await load(workspaceId, projectId);
  const character = await loadCharacter(projectId, characterId);
  const { costs } = await getStudioSettings();
  // The photo checks and the casting sheet rewritten from them (one casting's price).
  await charged(auth, workspaceId, projectId, 'MV_CASTING', costs.mvCasting, `Music video · ${project.title.slice(0, 50)}: face photos for ${character.name}`, async () => null);
  await sql`UPDATE mv_identity_captures SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now()
    WHERE project_id = ${projectId} AND character_id = ${characterId} AND status = 'OPEN'`;
  const token = newToken();
  const [row] = await sql<IdentityRow[]>`
    INSERT INTO mv_identity_captures (project_id, workspace_id, character_id, created_by, person_name, person_email, message, token, expires_at)
    VALUES (${projectId}, ${workspaceId}, ${characterId}, ${auth.userId}, ${input.personName}, ${input.personEmail.toLowerCase()}, ${input.message}, ${token}, now() + make_interval(mins => ${IDENTITY_MINUTES}))
    RETURNING *`;
  await invite(row!, token);
  logger.info({ projectId, characterId }, 'face photo link sent');
  return listIdentityCaptures(auth, workspaceId, projectId);
}

/** A new link (the old one stops working); the photos that passed are kept. Free. */
export async function resendIdentityCapture(auth: AuthContext, workspaceId: string, projectId: string, id: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (row.status === 'APPROVED' || row.status === 'CANCELED') throw AppError.badRequest('This link is finished. Send a new one to take the photos again.');
  const token = newToken();
  await sql`
    UPDATE mv_identity_captures SET status = 'OPEN', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END,
      token = ${token}, expires_at = now() + make_interval(mins => ${IDENTITY_MINUTES}), rounds = rounds + 1, upload_grants = 0, updated_at = now()
    WHERE id = ${id}`;
  await invite(await byId(id), token);
  return listIdentityCaptures(auth, workspaceId, projectId);
}

/**
 * Share by email: the link goes to their email (kept on the link). A live link is sent as it is;
 * an expired one gets a fresh link first (the old one stops working, passed photos are kept).
 */
export async function emailIdentityCapture(auth: AuthContext, workspaceId: string, projectId: string, id: string, email: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (row.status === 'APPROVED' || row.status === 'CANCELED') throw AppError.badRequest('This link is finished. Start a new set to take the photos again.');
  await sql`UPDATE mv_identity_captures SET person_email = ${email.trim().toLowerCase()}, updated_at = now() WHERE id = ${id}`;
  if (isOpen(row) && row.token) {
    await invite(await byId(id), row.token);
    return listIdentityCaptures(auth, workspaceId, projectId);
  }
  return resendIdentityCapture(auth, workspaceId, projectId, id);
}

/** Closes the link and deletes its photos (taken off the character first when it uses them). */
export async function cancelIdentityCapture(auth: AuthContext, workspaceId: string, projectId: string, id: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  await takeOff(row);
  await sql`UPDATE mv_identity_captures SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now() WHERE id = ${id}`;
  await Promise.all([deletePrefix(folder(row)), deletePrefix(stillPrefix(row))]).catch((error: unknown) => logger.warn({ err: error, id }, 'face photos not deleted'));
  return listIdentityCaptures(auth, workspaceId, projectId);
}

/**
 * The creator's say, at any time:
 *   approve    every required shot passed: the character uses the photos (again)
 *   unapprove  the character goes back to what it had; the photos stay here to approve again
 */
export async function decideIdentityCapture(auth: AuthContext, workspaceId: string, projectId: string, id: string, action: 'approve' | 'unapprove') {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (action === 'unapprove') {
    await takeOff(row);
    await sql`UPDATE mv_identity_captures SET owner_verdict = 'UNAPPROVED', owner_at = now(), updated_at = now() WHERE id = ${id}`;
    logger.info({ id }, 'face photos unapproved by the creator');
  } else {
    const missing = missingShots(row);
    if (missing.length) throw AppError.badRequest(`Not every photo has passed yet: ${missing.map((shot) => shot.label).join(', ')}.`);
    await sql`UPDATE mv_identity_captures SET owner_verdict = 'APPROVED', owner_at = now(), status = 'APPROVED', approved_at = COALESCE(approved_at, now()), token = NULL, updated_at = now() WHERE id = ${id}`;
    await putOn(await byId(id), false);
  }
  return listIdentityCaptures(auth, workspaceId, projectId);
}

/* ------------------------------------------------------------------ on the character */

/**
 * The character uses these photos: copied beside the character (they outlive the link's folder), put
 * first in the identity references and the expression stills. `recast`: the casting sheet (face, build,
 * proportions) is rewritten from them too, once (a failure there keeps the photos in use).
 */
async function putOn(row: IdentityRow, recast: boolean): Promise<void> {
  const character = (await loadCharacter(row.projectId, row.characterId)) as CharacterRow & { identity?: CharacterIdentity | null };
  const stills: IdentityStill[] = [];
  for (const shot of SHOTS) {
    const take = row.shots[shot.id];
    if (take?.status !== 'OK') continue;
    const key = stillKey(row, shot.id);
    if (!(await headObject(key))) await copyObject(take.key, key);
    stills.push({ shot: shot.id, label: shot.label, key });
  }
  const identity: CharacterIdentity = { captureId: row.id, at: new Date().toISOString(), stills };
  // What it had before, kept once (approving again never overwrites the first snapshot).
  const before: Applied = row.applied ?? {
    referenceKeys: character.referenceKeys.filter((key) => !isIdentityKey(key)),
    expressionKeys: (character.expressionKeys ?? []).filter((key) => !isIdentityKey(key)),
    identity: character.identity ?? null,
  };
  const referenceKeys = withIdentity(identity, character.referenceKeys);
  const expressionKeys = withIdentityExpressions(identity, character.expressionKeys ?? []);
  await sql`UPDATE mv_characters SET identity = ${json(identity)}, reference_keys = ${referenceKeys}::text[], expression_keys = ${expressionKeys}::text[], updated_at = now() WHERE id = ${row.characterId}`;
  await sql`UPDATE mv_identity_captures SET applied = ${json(before)}, updated_at = now() WHERE id = ${row.id}`;
  logger.info({ id: row.id, characterId: row.characterId, photos: stills.length }, 'face photos in use');
  if (recast) background(`${row.id}:cast`, () => recastFrom(row, character, identity));
}

/** The casting sheet rewritten from the face photos (face, build, proportions), keeping their order. */
async function recastFrom(row: IdentityRow, character: CharacterRow, identity: CharacterIdentity): Promise<void> {
  const { mv } = await load(row.workspaceId, row.projectId);
  const order = ['front', 'left', 'right', 'up', 'down', 'side-left', 'side-right', 'shoulders', 'waist', 'smile', 'belt'];
  const images = [
    ...order.flatMap((shot) => {
      const still = identity.stills.find((item) => item.shot === shot);
      return still ? [{ key: still.key, label: `real camera photo of them: ${still.label.toLowerCase()}` }] : [];
    }),
    ...character.referenceKeys.filter((key) => !isIdentityKey(key)).slice(0, 4).map((key) => ({ key, label: 'casting photo' })),
  ];
  const result = await castCharacter(character, images, mv.vision);
  await sql`
    UPDATE mv_characters SET profile = ${(result.profile + (result.notes ? `\n\nNote: ${result.notes}` : '')).slice(0, PROFILE_MAX)}, prompt = ${result.prompt.slice(0, PROMPT_MAX)}, cast_engine = ${result.engine}, updated_at = now()
    WHERE id = ${row.characterId} AND (identity ->> 'captureId') = ${row.id}`;
  logger.info({ id: row.id, characterId: row.characterId }, 'casting sheet rewritten from the face photos');
}

/** The character goes back to what it had before these photos (only when it uses them). */
async function takeOff(row: IdentityRow): Promise<void> {
  const character = (await loadCharacter(row.projectId, row.characterId).catch(() => null)) as (CharacterRow & { identity?: CharacterIdentity | null }) | null;
  if (!character || character.identity?.captureId !== row.id) return;
  const before = row.applied;
  const previous = before?.identity ?? null;
  const ours = new Set(character.identity.stills.map((still) => still.key));
  const referenceKeys = withIdentity(previous, [...character.referenceKeys.filter((key) => !ours.has(key)), ...(before?.referenceKeys ?? [])]);
  const expressionKeys = withIdentityExpressions(previous, [...(character.expressionKeys ?? []).filter((key) => !ours.has(key)), ...(before?.expressionKeys ?? [])]);
  await sql`UPDATE mv_characters SET identity = ${previous ? json(previous) : null}, reference_keys = ${referenceKeys}::text[], expression_keys = ${expressionKeys}::text[], updated_at = now() WHERE id = ${row.characterId}`;
  logger.info({ id: row.id, characterId: row.characterId }, 'face photos taken off the character');
}

/* ------------------------------------------------------------------ the person (no sign-in) */

async function byToken(token: string): Promise<IdentityRow | { replaced: true; next: string | null }> {
  const [row] = await sql<IdentityRow[]>`SELECT * FROM mv_identity_captures WHERE token = ${token}`;
  if (row) return row;
  const [old] = await sql<{ token: string | null; status: string }[]>`SELECT token, status FROM mv_identity_captures WHERE ${token} = ANY(previous_tokens) LIMIT 1`;
  if (old) return { replaced: true, next: old.status === 'OPEN' && old.token ? old.token : null };
  throw AppError.notFound('Face photo link');
}

async function openRow(token: string): Promise<IdentityRow> {
  const row = await byToken(token);
  if ('replaced' in row) throw AppError.conflict('This link was replaced by a newer one: check your email for the latest link.');
  if (!isOpen(row)) throw AppError.conflict(row.status === 'OPEN' ? 'This link has run out. Ask for a new one: the photos that passed are kept.' : 'This link is closed.');
  return row;
}

/** What the page shows: the shots in order, each one's state and coaching. */
export async function publicIdentity(token: string) {
  const found = await byToken(token);
  if ('replaced' in found) return { replaced: true as const, next: found.next };
  const row = found;
  resumeIdentityChecks(row);
  const [[project], [character], owner] = await Promise.all([
    sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`,
    sql<{ name: string }[]>`SELECT name FROM mv_characters WHERE id = ${row.characterId}`,
    prisma.user.findUnique({ where: { id: row.createdBy }, select: { displayName: true } }),
  ]);
  const status: Status = row.status === 'OPEN' && !isOpen(row) ? 'EXPIRED' : row.status;
  return {
    replaced: false as const,
    status,
    bot: env.BOT_NAME,
    app: env.APP_NAME,
    person: row.personName,
    character: character?.name ?? row.personName,
    project: project?.title ?? 'a music video',
    from: owner?.displayName ?? env.APP_NAME,
    message: row.message || null,
    minutes: IDENTITY_MINUTES,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    consentAt: row.consentAt?.toISOString() ?? null,
    shots: await Promise.all(
      SHOTS.map(async (shot) => {
        const take = row.shots[shot.id];
        return {
          id: shot.id,
          group: shot.group,
          label: shot.label,
          say: shot.say,
          optional: Boolean(shot.optional),
          status: take?.status ?? null,
          coach: take?.status === 'REDO' ? (take.coach ?? null) : null,
          attempts: take?.attempts ?? 0,
          photo: take?.key ? await readUrl(take.key) : null,
          /** The page compares turns against this (each side is the opposite of the other). */
          yaw: take?.measures?.yaw ?? null,
          pitch: take?.measures?.pitch ?? null,
        };
      }),
    ),
  };
}
export type PublicIdentity = Awaited<ReturnType<typeof publicIdentity>>;

export async function identityConsent(token: string, name: string, ip: string | null) {
  const row = await openRow(token);
  await sql`UPDATE mv_identity_captures SET consent_at = now(), consent_name = ${name}, consent_ip = ${ip}, updated_at = now() WHERE id = ${row.id}`;
  return { ok: true };
}

/** A one-shot upload address for one shot's photo (always through this API). */
export async function identityUpload(token: string, shot: string, input: z.infer<typeof identityUploadSchema>) {
  const row = await openRow(token);
  if (!row.consentAt) throw AppError.badRequest('Agree to how the photos are used first.');
  const type = input.contentType.toLowerCase().split(';')[0]!.trim();
  if (!PHOTO_TYPES.includes(type)) throw AppError.badRequest('The photo must be a JPEG, PNG or WebP.');
  if (input.size > PHOTO_MAX) throw AppError.badRequest('The photo is too large.');
  const [granted] = await sql<{ uploadGrants: number }[]>`
    UPDATE mv_identity_captures SET upload_grants = upload_grants + 1 WHERE id = ${row.id} AND upload_grants < ${UPLOAD_GRANTS} RETURNING upload_grants`;
  if (!granted) throw AppError.badRequest('Too many photos on this link. Ask for a new one.');
  const key = `${folder(row)}${shot}/${randomUUID().slice(0, 8)}.${type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'}`;
  return { key, uploadUrl: await presignPut(key, type, PHOTO_MAX, { relay: true }) };
}

/** A shot's photo arrived: checked now (the page follows its status). */
export async function identityDone(token: string, shot: string, input: z.infer<typeof identityDoneSchema>) {
  const row = await openRow(token);
  if (!input.key.startsWith(`${folder(row)}${shot}/`)) throw AppError.badRequest('That photo does not belong to this shot.');
  const head = await headObject(input.key);
  if (!head) throw AppError.badRequest('The photo did not arrive. Take it again.');
  const previous = row.shots[shot];
  if (previous?.key && previous.key !== input.key) await deleteObject(previous.key).catch(() => undefined);
  await setShot(row.id, shot, { status: 'CHECKING', key: input.key, at: new Date().toISOString(), attempts: (previous?.attempts ?? 0) + 1, measures: input.measures });
  background(`${row.id}:${shot}`, () => checkShot(row.id, shot));
  return publicIdentity(token);
}

/** Deletes a shot's photo so it can be taken fresh. */
export async function identityRetake(token: string, shot: string) {
  const row = await openRow(token);
  const take = row.shots[shot];
  if (take?.key) await deleteObject(take.key).catch(() => undefined);
  await sql`UPDATE mv_identity_captures SET shots = shots - ${shot}::text, updated_at = now() WHERE id = ${row.id}`;
  return publicIdentity(token);
}

/** Every required shot passed: the character uses the photos now and the creator is emailed. */
export async function identityFinish(token: string) {
  const row = await openRow(token);
  const missing = missingShots(row);
  if (missing.length) throw AppError.badRequest(`A few photos are still needed: ${missing.map((shot) => shot.label).join(', ')}.`);
  await sql`UPDATE mv_identity_captures SET status = 'APPROVED', approved_at = now(), updated_at = now() WHERE id = ${row.id}`;
  const approved = await byId(row.id);
  await putOn(approved, true);
  background(`${row.id}:mail`, () => doneMail(approved));
  return publicIdentity(token);
}

async function doneMail(row: IdentityRow): Promise<void> {
  const [[project], [character], owner] = await Promise.all([
    sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`,
    sql<{ name: string }[]>`SELECT name FROM mv_characters WHERE id = ${row.characterId}`,
    prisma.user.findUnique({ where: { id: row.createdBy }, select: { email: true } }),
  ]);
  if (!owner?.email) return;
  await sendMail(
    owner.email,
    identityDoneMail({
      person: row.personName,
      character: character?.name ?? row.personName,
      project: project?.title ?? 'your music video',
      photos: Object.values(row.shots).filter((take) => take.status === 'OK').length,
      url: `${env.WEB_APP_URL}/dashboard/music-video/${row.projectId}#face-photos`,
    }),
  );
}

/* ------------------------------------------------------------------ the check */

const measured = (measures: Measures | undefined): string =>
  measures
    ? measures.manual
      ? ' (the face tracker could not read this one: the person pressed the shutter)'
      : ` (face tracking when it was taken: head turn ${Math.round(measures.yaw)}°, nod ${Math.round(measures.pitch)}°, smile ${Math.round(measures.smile * 100)}%, jaw open ${Math.round(measures.open * 100)}%, brows up ${Math.round(measures.brow * 100)}%, brows down ${Math.round(measures.frown * 100)}%, eyes closed ${Math.round(measures.blink * 100)}%, face ${Math.round(measures.faceWidth * 100)}% of the width)`
    : '';

/** One photo checked: its size, then the director (against their straight-on photo). */
async function checkShot(id: string, shotId: string): Promise<void> {
  const row = await byId(id);
  const take = row.shots[shotId];
  const shot = shotById.get(shotId);
  if (!take || take.status !== 'CHECKING' || !shot) return;
  const finish = async (state: Partial<ShotState>): Promise<void> => {
    // Only the photo that was checked (a newer one may have arrived meanwhile).
    const now = await byId(id);
    if (now.shots[shotId]?.key !== take.key) return;
    await setShot(id, shotId, { ...take, ...state, checkedAt: new Date().toISOString() });
  };
  try {
    const size = await photoSize(take.key);
    if (size && Math.min(size.width, size.height) < MIN_SHORT_SIDE) {
      await finish({ status: 'REDO', ...size, coach: 'The photo came out too small to show your face in detail. Use the phone’s front camera in good light and take it again.' });
      return;
    }
    const front = shotId === 'front' ? null : row.shots['front'];
    const reference = front?.status === 'OK' ? front.key : null;
    const blocks = await Promise.all([photoBlock(take.key), ...(reference ? [photoBlock(reference)] : [])]);
    const { data } = await parse(
      'music-video',
      CheckSchema,
      `You are ${env.BOT_NAME}, checking a face reference photo a real person took of themselves for their own music video. ` +
        'The photo will be the video model’s reference for who this person is, so it must be a sharp, honest, unedited photo of their real face (or body framing, when asked). ' +
        'Judge only that. Never comment on looks, weight or attractiveness. Be kind and specific.',
      [
        { type: 'text', text: `Asked for: ${shot.label}: ${shot.check}.${measured(take.measures)}` },
        blocks[0]!,
        ...(reference ? [{ type: 'text' as const, text: 'Their straight-on reference photo (for "samePerson"):' }, blocks[1]!] : []),
      ],
      { effort: 'low' },
    );
    const ok = data.onePerson && data.sharp && data.lit && data.natural && data.unobstructed && data.matches && (reference ? data.samePerson : true);
    const fallback = !data.natural
      ? 'Turn off any beauty mode, filter or effect in the camera and take it again: we need your real face.'
      : !data.sharp
        ? 'It came out a little blurred: hold still for a second when the guide turns green.'
        : !data.lit
          ? 'Your face is too dark: face a window or a lamp and take it again.'
          : 'Take this one again, as the guide says.';
    await finish({ status: ok ? 'OK' : 'REDO', ...(size ?? {}), note: data.note.slice(0, 300), ...(ok ? {} : { coach: (data.coach.trim() || fallback).slice(0, 400) }) });
  } catch (error) {
    logger.warn({ err: error, id, shot: shotId }, 'face photo not checked');
    // The AI is unavailable: the photo is not passed blind; the person can send it again.
    await finish({ status: 'REDO', coach: `${env.BOT_NAME} could not check this photo just now. Take it again in a moment.` });
  }
}

async function photoSize(key: string): Promise<{ width: number; height: number } | null> {
  const dir = await mkdtemp(join(tmpdir(), 'identity-'));
  try {
    const file = join(dir, 'photo');
    await downloadToFile(key, file);
    const info = await probe(file);
    return { width: info.width, height: info.height };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Picks up checks a restart dropped (any page view of the link calls it). */
export function resumeIdentityChecks(row: Pick<IdentityRow, 'id' | 'shots'>): void {
  for (const [shot, take] of Object.entries(row.shots)) {
    if (take.status === 'CHECKING' && Date.now() - new Date(take.at).getTime() > 3 * 60_000) background(`${row.id}:${shot}`, () => checkShot(row.id, shot));
  }
}
