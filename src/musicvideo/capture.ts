/**
 * Performance capture: the lead singer's real expressions and lip movement, recorded on a link.
 *
 * The creator sends the singer a link by email (one link at a time). The link's 30 minutes are only the
 * window for recording the singing guide, never a limit on the project: the checks, the director's
 * review and everything made from it afterwards take as long as they take. On it, with no
 * account, the singer records themselves on camera singing along to the song, part by part (consecutive
 * lines, up to ~30 s each), coached by the director on the parts that need care (fast lines, ad-libs,
 * pidgin, held notes). Every part is checked as soon as it is sent:
 *
 *   in time     the singer's voice against when each word is heard (capturePlan.voicingMatch):
 *               how well and how late or early, and whether the song is leaking into the mic
 *   on camera   frames taken mid-line, read by the director: one face, front-on, lit, mouth clear,
 *               really singing; plus what the face does on each line
 *
 * A part that fails is sung again on the spot, with the reason. When every part passes, the director
 * reviews the whole session. Approved: the character gets singing stills (expression_keys), how this
 * person sings (performance) and a still + note per sung line (mv_characters.capture), and whoever
 * started it is emailed. Not approved: a new link for the parts to redo is emailed and the old one
 * stops working.
 *
 * Only ever a guide for expression and lip movement: the look on screen (face, styling, wardrobe,
 * light, place) comes from the casting photos and the scene, never from these recordings.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { sendMail } from '../services/mail/mail.service.js';
import { captureDoneMail, captureInviteMail } from '../services/mail/templates.js';
import { copyObject, deletePrefix, downloadToFile, headObject, keys, presignPut, readUrl, uploadFile } from '../services/storage.service.js';
import { parse, photoBlock } from '../studio/director.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { expectedVoicing, lineDensity, planParts, voicingMatch, type CapturePart, type CharacterCapture } from './capturePlan.js';
export type { CharacterCapture } from './capturePlan.js';
import { access, charged, load, loadCharacter } from './service.js';

/** How long a link stays open. */
export const LINK_MINUTES = 30;
/** A part recorded just before the window closed can still be sent (and the session finished) this long after. */
export const SEND_GRACE_MINUTES = 10;
/** Links the director sends on its own for retakes; after that the creator resends. */
const AUTO_ROUNDS = 4;
const UPLOAD_GRANTS = 80;
const TAKE_MAX = 300 * 1024 ** 2;
const VIDEO_TYPES = ['video/webm', 'video/mp4', 'video/quicktime', 'video/x-matroska'];
/** Mic level frames per second (20 ms). */
const RATE = 50;
/** Frames read per part (one per line, mid-line). */
const FRAMES_MAX = 10;

/* ------------------------------------------------------------------ types */

export interface PartGuide extends CapturePart {
  tips: string[];
  /** Words or lines that need extra clarity, quoted exactly. */
  tricky: string[];
}

export interface TakeState {
  status: 'CHECKING' | 'OK' | 'REDO';
  key: string;
  contentType: string;
  /** Milliseconds into the recording when the song started playing (from the page). */
  offsetMs: number;
  at: string;
  attempts: number;
  sync?: { lag: number; agreement: number; coverage: number; bleed: boolean } | undefined;
  look?: { face: boolean; frontal: boolean; light: boolean; mouth: boolean; onePerson: boolean; singing: boolean; expressive: boolean } | undefined;
  /** One frame per line (same order as the part's lines), mid-line. */
  frames?: string[] | undefined;
  /** What the face does on each line (same order). */
  lineNotes?: string[] | undefined;
  /** Indexes of the frames that best show how they sing. */
  best?: number[] | undefined;
  /** For the singer: what to change (when REDO). */
  coach?: string | undefined;
  checkedAt?: string | undefined;
}

interface Review {
  verdict: 'APPROVE' | 'RETAKES';
  summary: string;
  retakes: { part: number; reason: string; howTo: string }[];
  profile: string;
  at: string;
}

interface CaptureRow {
  id: string;
  projectId: string;
  workspaceId: string;
  characterId: string;
  createdBy: string;
  singerName: string;
  singerEmail: string;
  message: string;
  status: 'OPEN' | 'REVIEWING' | 'RETAKES' | 'APPROVED' | 'EXPIRED' | 'CANCELED';
  token: string | null;
  expiresAt: Date | null;
  askParts: number[];
  previousTokens: string[];
  rounds: number;
  uploadGrants: number;
  songKey: string;
  parts: PartGuide[];
  takes: Record<string, TakeState>;
  review: Review | null;
  consentAt: Date | null;
  consentName: string | null;
  reviewingAt: Date | null;
  approvedAt: Date | null;
  createdAt: Date;
}

/* ------------------------------------------------------------------ schemas */

export const startSchema = z.strictObject({
  singerName: z.string().trim().min(2).max(120),
  singerEmail: z.email().max(200),
  message: z.string().trim().max(600).default(''),
});
export const consentSchema = z.strictObject({ name: z.string().trim().min(2).max(120) });
export const uploadSchema = z.strictObject({ contentType: z.string().trim().min(1).max(100), size: z.number().int().positive() });
export const doneSchema = z.strictObject({ key: z.string().min(1).max(600), offsetMs: z.number().min(0).max(15_000), contentType: z.string().trim().min(1).max(100) });

const GuideSchema = z.object({
  general: z.array(z.string()).describe('3-5 short setup tips for recording on a phone or laptop (headphones, light in front, face filling the oval, sing out as at a real show)'),
  parts: z.array(
    z.object({
      index: z.number().int(),
      tips: z.array(z.string()).describe('0-3 short tips on how to deliver THIS part for the camera, only where it helps (a fast run, a held note, a whispered line, an ad-lib, a language switch)'),
      tricky: z.array(z.string()).describe('Words or short phrases from this part that need extra clarity on the lips, quoted exactly as written; empty when none'),
    }),
  ),
});

const LookSchema = z.object({
  face: z.boolean().describe('One face is clearly in frame in most frames'),
  frontal: z.boolean().describe('The face is turned toward the camera (within about 45 degrees) in most frames'),
  light: z.boolean().describe('The face is lit well enough to read the mouth, eyes and brows (not backlit, not dark)'),
  mouth: z.boolean().describe('The mouth is visible and unobstructed (no microphone, hand, hair or mask over it)'),
  onePerson: z.boolean().describe('Only one person is in the frames'),
  singing: z.boolean().describe('In the frames taken mid-line the mouth is visibly forming words (open, shaped), not closed'),
  expressive: z.boolean().describe('The face carries the emotion of the lines (brows, eyes, cheeks), not blank'),
  lineNotes: z.array(z.string()).describe('One short note per frame, same order: what the face does on that line (mouth opening, jaw, brows, eyes, head), for a video model. Movement and expression only, never looks or clothes.'),
  best: z.array(z.number().int()).describe('Indexes of up to 3 frames that best show how this person sings (clear mouth shape, real emotion)'),
  coach: z.string().describe('If something must be redone: one or two friendly, specific sentences telling the singer what to change. Empty when it is usable.'),
});

const ReviewSchema = z.object({
  verdict: z.enum(['APPROVE', 'RETAKES']).describe('APPROVE when every part gives a clear, in-time, readable guide; RETAKES when some part would mislead the singing shots'),
  summary: z.string().describe('For whoever started it, 1-2 plain sentences on what was captured (or what needs redoing).'),
  retakes: z.array(z.object({ part: z.number().int(), reason: z.string().describe('Short, for the singer'), howTo: z.string().describe('How to sing it this time, one sentence') })),
  profile: z
    .string()
    .describe(
      'How this person sings, for a video model, 80-160 words: how wide the mouth opens on vowels, jaw, lips on consonants, brows and eyes, head and shoulder movement, how it changes between soft lines and big ones, habits (eyes closed on held notes, a head tilt, a smile into lines). Movement and expression only: never their looks, clothes, room or light.',
    ),
  stills: z.array(z.number().int()).describe('Indexes of 3-6 of the frames shown with the most useful, varied expressions (soft, intense, belting, smiling)'),
});

/* ------------------------------------------------------------------ helpers */

const linkUrl = (token: string): string => `${env.WEB_APP_URL}/performance-capture/${token}`;
const folder = (row: Pick<CaptureRow, 'workspaceId' | 'projectId' | 'id'>): string => `${keys.studio(row.workspaceId, row.projectId)}/captures/${row.id}/`;
const newToken = (): string => randomBytes(24).toString('base64url');
const isOpen = (row: CaptureRow, graceMinutes = 0): boolean =>
  row.status === 'OPEN' && Boolean(row.token) && Boolean(row.expiresAt && row.expiresAt.getTime() + graceMinutes * 60_000 > Date.now());

async function byId(captureId: string): Promise<CaptureRow> {
  const [row] = await sql<CaptureRow[]>`SELECT * FROM mv_captures WHERE id = ${captureId}`;
  if (!row) throw AppError.notFound('Performance capture');
  return row;
}

async function setTake(captureId: string, index: number, take: TakeState): Promise<void> {
  await sql`UPDATE mv_captures SET takes = jsonb_set(takes, ${[String(index)]}::text[], ${json(take)}), updated_at = now() WHERE id = ${captureId}`;
}

/** Jobs running in this worker (a restart loses them: views start them again when they look stuck). */
const running = new Set<string>();
function background(id: string, job: () => Promise<void>): void {
  if (running.has(id)) return;
  running.add(id);
  void job()
    .catch((error: unknown) => logger.warn({ err: error, id }, 'performance capture job failed'))
    .finally(() => running.delete(id));
}

/** Picks up checks and reviews a restart dropped. */
function resume(row: CaptureRow): void {
  const stale = (at: string | Date | null | undefined, minutes: number): boolean => Boolean(at && Date.now() - new Date(at).getTime() > minutes * 60_000);
  for (const [index, take] of Object.entries(row.takes)) {
    if (take.status === 'CHECKING' && stale(take.at, 4)) background(`${row.id}:${index}`, () => evaluateTake(row.id, Number(index)));
  }
  if (row.status === 'REVIEWING' && stale(row.reviewingAt, 6)) background(`${row.id}:review`, () => reviewCapture(row.id));
}

async function singerInvite(row: CaptureRow, token: string, retakes?: { part: number; reason: string }[]): Promise<void> {
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { displayName: true } });
  await sendMail(
    row.singerEmail,
    captureInviteMail({
      singer: row.singerName,
      from: owner?.displayName ?? env.APP_NAME,
      project: project?.title ?? 'your music video',
      minutes: LINK_MINUTES,
      parts: row.parts.length,
      retakes,
      message: row.message || undefined,
      url: linkUrl(token),
    }),
  );
}

/* ------------------------------------------------------------------ the creator */

async function ownerView(row: CaptureRow) {
  resume(row);
  const open = isOpen(row);
  const takes = row.parts.map((part) => {
    const take = row.takes[String(part.index)];
    return { index: part.index, from: part.from, to: part.to, lines: part.lines.length, status: take?.status ?? null, coach: take?.coach ?? null, attempts: take?.attempts ?? 0 };
  });
  const character = await sql<{ capture: CharacterCapture | null; expressionKeys: string[] | null }[]>`SELECT capture, expression_keys FROM mv_characters WHERE id = ${row.characterId}`;
  const applied = character[0]?.capture?.captureId === row.id ? character[0].capture : null;
  const review = row.review && 'verdict' in row.review ? row.review : null;
  return {
    id: row.id,
    characterId: row.characterId,
    singerName: row.singerName,
    singerEmail: row.singerEmail,
    status: row.status === 'OPEN' && !open ? ('EXPIRED' as const) : row.status,
    url: open && row.token ? linkUrl(row.token) : null,
    expiresAt: open ? row.expiresAt!.toISOString() : null,
    rounds: row.rounds,
    askParts: row.askParts,
    parts: takes,
    consentAt: row.consentAt?.toISOString() ?? null,
    review,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    // The singing stills the capture gave the character (what the singing shots now start from).
    stills: applied ? await Promise.all((character[0]?.expressionKeys ?? []).filter((key) => key.includes('/capture/')).map((key) => readUrl(key))) : [],
    lines: applied ? applied.lines.length : 0,
    createdAt: row.createdAt.toISOString(),
  };
}
export type CaptureView = Awaited<ReturnType<typeof ownerView>>;

export async function listCaptures(auth: AuthContext, workspaceId: string, projectId: string): Promise<CaptureView[]> {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const rows = await sql<CaptureRow[]>`SELECT DISTINCT ON (character_id) * FROM mv_captures WHERE project_id = ${projectId} AND status <> 'CANCELED' ORDER BY character_id, created_at DESC`;
  return Promise.all(rows.map(ownerView));
}

/** The song the singer sings along to, and its timed lyrics. */
async function songFor(projectId: string, mv: { originalSongId: string | null; lyrics: { lines: { start: number; end: number; text: string }[]; words?: { w: string; s: number; e: number }[] | null } | null }, musicAssetId: string | null) {
  const ids = [mv.originalSongId, musicAssetId].filter((id): id is string => Boolean(id));
  const assets = ids.length ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ANY(${ids}::uuid[]) AND project_id = ${projectId}` : [];
  const song = assets.find((asset) => asset.id === mv.originalSongId) ?? assets.find((asset) => asset.id === musicAssetId);
  if (!song) throw AppError.badRequest('Upload the song first: the singer sings along to it.');
  const lines = mv.lyrics?.lines ?? [];
  if (!lines.some((line) => line.text.trim() && line.end > line.start)) throw AppError.badRequest('Add and time the lyrics first (Song & vision): each part of the capture follows the lines.');
  return { key: song.key, seconds: song.meta.durationSec ?? Infinity, lines, words: mv.lyrics?.words ?? [] };
}

/** The director's coaching for each part (one call, at the start). */
async function coach(parts: CapturePart[], context: { title: string; artist: string; language: string | null }): Promise<{ general: string[]; parts: PartGuide[] }> {
  const text = parts
    .map(
      (part) =>
        `<part index="${part.index}">\n${part.lines.map((line) => `${line.text} (${lineDensity(line).toFixed(1)} words/s${line.end - line.start > 4 ? ', held' : ''})`).join('\n')}\n</part>`,
    )
    .join('\n');
  try {
    const { data } = await parse(
      'music-video',
      GuideSchema,
      `You are ${env.BOT_NAME}, a music-video director coaching a singer who will record themselves on a phone camera, singing along to their song part by part. ` +
        'The recording guides how their face and lips move in the video, so every word must read on the lips and the emotion must show. ' +
        'Flag only what needs care: fast runs (over ~3.5 words/s), ad-libs, words in pidgin or another language, held notes, whispered or spoken lines. Be warm, short and concrete.',
      [{ type: 'text', text: `<song title="${context.title}" artist="${context.artist}" language="${context.language ?? ''}">\n${text}\n</song>` }],
      { effort: 'low' },
    );
    return {
      general: data.general.slice(0, 5),
      parts: parts.map((part) => {
        const guide = data.parts.find((item) => item.index === part.index);
        return { ...part, tips: (guide?.tips ?? []).slice(0, 3), tricky: (guide?.tricky ?? []).slice(0, 6) };
      }),
    };
  } catch (error) {
    logger.warn({ err: error }, 'capture coaching failed; plain parts');
    return { general: [], parts: parts.map((part) => ({ ...part, tips: [], tricky: [] })) };
  }
}

/** Starts a capture for a character: plans the parts, coaches them, emails the singer the link. */
export async function startCapture(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, input: z.infer<typeof startSchema>) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  const character = await loadCharacter(projectId, characterId);
  const song = await songFor(projectId, mv, project.musicAssetId);
  const parts = planParts(song.lines, song.words ?? [], song.seconds);
  if (parts.length === 0) throw AppError.badRequest('No sung lines to record: time the lyrics first.');
  const { costs } = await getStudioSettings();
  const guide = await charged(auth, workspaceId, projectId, 'MV_CASTING', costs.mvCasting, `Music video · ${project.title.slice(0, 50)}: performance capture for ${character.name}`, () =>
    coach(parts, { title: project.title, artist: mv.artistName, language: mv.lyrics?.language ?? null }),
  );
  // One capture per character at a time: an earlier one still out is closed.
  await sql`UPDATE mv_captures SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now()
    WHERE project_id = ${projectId} AND character_id = ${characterId} AND status IN ('OPEN', 'REVIEWING', 'RETAKES', 'EXPIRED')`;
  const token = newToken();
  const plan: PartGuide[] = guide.parts;
  const [row] = await sql<CaptureRow[]>`
    INSERT INTO mv_captures (project_id, workspace_id, character_id, created_by, singer_name, singer_email, message, token, expires_at, ask_parts, song_key, parts, review)
    VALUES (${projectId}, ${workspaceId}, ${characterId}, ${auth.userId}, ${input.singerName}, ${input.singerEmail.toLowerCase()}, ${input.message}, ${token},
      now() + make_interval(mins => ${LINK_MINUTES}), ${plan.map((part) => part.index)}::int[], ${song.key}, ${json(plan)}, ${json({ general: guide.general })})
    RETURNING *`;
  await singerInvite(row!, token);
  logger.info({ projectId, characterId, parts: plan.length }, 'performance capture link sent');
  return listCaptures(auth, workspaceId, projectId);
}

/** A new link for the parts still to record (the old one stops working). Free. */
export async function resendCapture(auth: AuthContext, workspaceId: string, projectId: string, captureId: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await byId(captureId);
  if (row.projectId !== projectId) throw AppError.notFound('Performance capture');
  if (row.status === 'APPROVED' || row.status === 'CANCELED') throw AppError.badRequest('This capture is finished. Start a new one to record again.');
  if (row.status === 'REVIEWING') throw AppError.badRequest(`${env.BOT_NAME} is reviewing it now; a new link goes out by itself if anything needs redoing.`);
  const missing = row.parts.filter((part) => row.takes[String(part.index)]?.status !== 'OK').map((part) => part.index);
  const token = await relink(row, missing.length ? missing : row.parts.map((part) => part.index), row.rounds + 1);
  await singerInvite(await byId(captureId), token);
  return listCaptures(auth, workspaceId, projectId);
}

async function relink(row: CaptureRow, parts: number[], rounds: number): Promise<string> {
  const token = newToken();
  await sql`
    UPDATE mv_captures SET status = 'OPEN', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END,
      token = ${token}, expires_at = now() + make_interval(mins => ${LINK_MINUTES}), ask_parts = ${parts}::int[], rounds = ${rounds}, upload_grants = 0, updated_at = now()
    WHERE id = ${row.id}`;
  return token;
}

export async function cancelCapture(auth: AuthContext, workspaceId: string, projectId: string, captureId: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await byId(captureId);
  if (row.projectId !== projectId) throw AppError.notFound('Performance capture');
  await sql`UPDATE mv_captures SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now() WHERE id = ${captureId}`;
  // An approved capture's stills were copied to the character: only the raw recordings go.
  await deletePrefix(folder(row)).catch((error: unknown) => logger.warn({ err: error, captureId }, 'capture files not deleted'));
  return listCaptures(auth, workspaceId, projectId);
}

/* ------------------------------------------------------------------ the singer (public) */

async function byToken(token: string): Promise<CaptureRow | { replaced: true }> {
  const [row] = await sql<CaptureRow[]>`SELECT * FROM mv_captures WHERE token = ${token}`;
  if (row) return row;
  const [old] = await sql<{ id: string }[]>`SELECT id FROM mv_captures WHERE ${token} = ANY(previous_tokens) LIMIT 1`;
  if (old) return { replaced: true };
  throw AppError.notFound('Recording link');
}

/** The link, open for recording (`sending`: also in the grace after the window, to send what was recorded in time). */
async function openRow(token: string, sending = false): Promise<CaptureRow> {
  const row = await byToken(token);
  if ('replaced' in row) throw AppError.conflict('This link was replaced by a newer one: check your email for the latest link.');
  if (!isOpen(row, sending ? SEND_GRACE_MINUTES : 0)) {
    throw AppError.conflict(
      row.status === 'OPEN' ? `The ${LINK_MINUTES}-minute window for recording the singing guide has closed. Ask for a new link: the parts that passed are kept.` : 'This link is closed.',
    );
  }
  return row;
}

/** What the singer's page shows. */
export async function publicCapture(token: string) {
  const found = await byToken(token);
  if ('replaced' in found) return { status: 'REPLACED' as const };
  const row = found;
  resume(row);
  const [project] = await sql<{ title: string; artistName: string | null }[]>`
    SELECT p.title, m.artist_name FROM studio_projects p LEFT JOIN mv_projects m ON m.project_id = p.id WHERE p.id = ${row.projectId}`;
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { displayName: true } });
  const status = row.status === 'OPEN' && !isOpen(row, SEND_GRACE_MINUTES) ? 'EXPIRED' : row.status;
  return {
    status,
    project: { title: project?.title ?? 'Music video', artist: project?.artistName ?? '' },
    singer: row.singerName,
    from: owner?.displayName ?? env.APP_NAME,
    bot: env.BOT_NAME,
    message: row.message,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    consentAt: row.consentAt?.toISOString() ?? null,
    general: (row.review as unknown as { general?: string[] } | null)?.general ?? [],
    songUrl: status === 'OPEN' ? await readUrl(row.songKey) : null,
    askParts: row.askParts,
    parts: row.parts.map((part) => {
      const take = row.takes[String(part.index)];
      return {
        index: part.index,
        from: part.from,
        to: part.to,
        lines: part.lines,
        tips: part.tips,
        tricky: part.tricky,
        take: take ? { status: take.status, coach: take.coach ?? null, attempts: take.attempts } : null,
      };
    }),
  };
}

export async function captureConsent(token: string, name: string, ip: string | null) {
  const row = await openRow(token);
  await sql`UPDATE mv_captures SET consent_at = now(), consent_name = ${name}, consent_ip = ${ip}, updated_at = now() WHERE id = ${row.id}`;
  return { ok: true };
}

/** A one-shot upload address for one part's recording. */
export async function captureUpload(token: string, partIndex: number, input: z.infer<typeof uploadSchema>) {
  const row = await openRow(token, true);
  if (!row.consentAt) throw AppError.badRequest('Agree to how the recording is used first.');
  if (!row.askParts.includes(partIndex)) throw AppError.badRequest('This link does not ask for that part.');
  const type = input.contentType.toLowerCase().split(';')[0]!.trim();
  if (!VIDEO_TYPES.includes(type)) throw AppError.badRequest('The recording must be a video (WebM or MP4).');
  if (input.size > TAKE_MAX) throw AppError.badRequest('The recording is too large. Record the part again.');
  const [granted] = await sql<{ uploadGrants: number }[]>`
    UPDATE mv_captures SET upload_grants = upload_grants + 1 WHERE id = ${row.id} AND upload_grants < ${UPLOAD_GRANTS} RETURNING upload_grants`;
  if (!granted) throw AppError.badRequest('Too many recordings on this link. Ask for a new one.');
  const key = `${folder(row)}part-${partIndex}/${randomUUID().slice(0, 8)}.${type === 'video/webm' || type === 'video/x-matroska' ? 'webm' : 'mp4'}`;
  return { key, uploadUrl: await presignPut(key, type, TAKE_MAX) };
}

/** A part's recording arrived: it is checked now (the page follows its status). */
export async function captureDone(token: string, partIndex: number, input: z.infer<typeof doneSchema>) {
  const row = await openRow(token, true);
  if (!row.askParts.includes(partIndex)) throw AppError.badRequest('This link does not ask for that part.');
  if (!input.key.startsWith(`${folder(row)}part-${partIndex}/`)) throw AppError.badRequest('That recording does not belong to this part. Record it again.');
  if (!(await headObject(input.key))) throw AppError.badRequest('The recording has not finished uploading.');
  const previous = row.takes[String(partIndex)];
  await setTake(row.id, partIndex, {
    status: 'CHECKING',
    key: input.key,
    contentType: input.contentType,
    offsetMs: input.offsetMs,
    at: new Date().toISOString(),
    attempts: (previous?.attempts ?? 0) + 1,
  });
  background(`${row.id}:${partIndex}`, () => evaluateTake(row.id, partIndex));
  return publicCapture(token);
}

/** Every part passed: the director reviews the whole session. */
export async function captureFinish(token: string) {
  const row = await openRow(token, true);
  const waiting = row.askParts.filter((index) => row.takes[String(index)]?.status !== 'OK');
  if (waiting.length) throw AppError.badRequest(`Part ${waiting.map((index) => index + 1).join(', ')} still need${waiting.length === 1 ? 's' : ''} a take that passes the check.`);
  await sql`UPDATE mv_captures SET status = 'REVIEWING', reviewing_at = now(), updated_at = now() WHERE id = ${row.id} AND status = 'OPEN'`;
  background(`${row.id}:review`, () => reviewCapture(row.id));
  return publicCapture(token);
}

/* ------------------------------------------------------------------ the checks */

/** dB per 20 ms frame of the recording's sound. */
async function levelsOf(file: string, dir: string): Promise<number[]> {
  const raw = join(dir, 'mic.raw');
  await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-acodec', 'pcm_s16le', raw]);
  const pcm = await readFile(raw);
  const size = 8000 / RATE;
  const out: number[] = [];
  for (let start = 0; start + size * 2 <= pcm.length; start += size * 2) {
    let sum = 0;
    for (let offset = 0; offset < size; offset += 1) {
      const value = pcm.readInt16LE(start + offset * 2) / 32768;
      sum += value * value;
    }
    out.push(10 * Math.log10(sum / size + 1e-10));
  }
  return out;
}

async function evaluateTake(captureId: string, partIndex: number): Promise<void> {
  const row = await byId(captureId);
  const take = row.takes[String(partIndex)];
  const part = row.parts.find((item) => item.index === partIndex);
  if (!take || !part || take.status !== 'CHECKING') return;
  const dir = await mkdtemp(join(tmpdir(), 'capture-'));
  try {
    const video = join(dir, 'take');
    await downloadToFile(take.key, video);
    const { durationSec } = await probe(video);
    const length = part.to - part.from;
    const offset = take.offsetMs / 1000;
    const done = async (patch: Partial<TakeState>): Promise<void> => setTake(captureId, partIndex, { ...take, ...patch, checkedAt: new Date().toISOString() });
    if (!durationSec || durationSec < length * 0.8 + offset) {
      await done({ status: 'REDO', coach: 'The recording stopped early. Sing the whole part, to the end of the last line.' });
      return;
    }
    // In time: the voice against when each word is heard (song time = part.from + t - offset).
    const levels = await levelsOf(video, dir).catch(() => [] as number[]);
    const expected = expectedVoicing(part, part.from - offset, durationSec, RATE);
    const sync = levels.length ? voicingMatch(levels, expected, RATE) : { lag: 0, agreement: 0, coverage: 0, bleed: false };

    // On camera: one frame per line, mid-line (moved by the measured lag).
    const lines = part.lines.slice(0, FRAMES_MAX);
    const frames: string[] = [];
    for (const [index, line] of lines.entries()) {
      const at = Math.min(durationSec - 0.05, Math.max(0, (line.start + line.end) / 2 - part.from + offset + sync.lag));
      const file = join(dir, `line-${index}.jpg`);
      await ffmpeg(['-ss', at.toFixed(2), '-i', video, '-frames:v', '1', '-vf', "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', file]);
      const key = `${folder(row)}part-${partIndex}/frames/${randomUUID().slice(0, 8)}-${index}.jpg`;
      await uploadFile(key, file, 'image/jpeg');
      frames.push(key);
    }
    const blocks = await Promise.all(frames.map((key) => photoBlock(key)));
    const { data: look } = await parse(
      'music-video',
      LookSchema,
      `You are ${env.BOT_NAME}, checking a singer's self-recorded performance capture for a music video. The frames guide how their face and lips move in the video's singing shots, ` +
        'so judge only what matters for that: one face, front-on, lit enough to read, mouth clear and visibly forming the words, real emotion. Never comment on looks. Be kind and specific.',
      [
        { type: 'text', text: `Part ${partIndex + 1}. Each frame is taken in the middle of a sung line:` },
        ...lines.flatMap((line, index) => [{ type: 'text' as const, text: `Frame ${index}: “${line.text}”` }, blocks[index]!]),
      ],
      { effort: 'low' },
    );
    const visual = look.face && look.mouth && look.light && look.onePerson && look.singing;
    const inTime = sync.agreement >= 0.66 && sync.coverage >= 0.55 && !sync.bleed;
    const reasons: string[] = [];
    if (sync.bleed) reasons.push('The song is coming through the microphone: please wear headphones so only your voice is recorded.');
    else if (!inTime) reasons.push(sync.coverage < 0.55 ? 'Your voice was hard to hear on several lines: sing out every word, close to the phone.' : 'Some lines were out of time with the song: follow the highlighted words and sing right on them.');
    if (Math.abs(sync.lag) > 0.45 && !sync.bleed) reasons.push(`You came in about ${Math.abs(sync.lag).toFixed(1)} s ${sync.lag > 0 ? 'late' : 'early'}: start each line on the highlight.`);
    if (!visual && look.coach.trim()) reasons.push(look.coach.trim());
    else if (!visual) reasons.push('Keep your whole face in the oval, facing the camera, lit from the front, with nothing over your mouth.');
    await done({
      status: inTime && visual ? 'OK' : 'REDO',
      sync,
      look: { face: look.face, frontal: look.frontal, light: look.light, mouth: look.mouth, onePerson: look.onePerson, singing: look.singing, expressive: look.expressive },
      frames,
      lineNotes: look.lineNotes.slice(0, frames.length).map((note) => note.slice(0, 200)),
      best: look.best.filter((index) => index >= 0 && index < frames.length).slice(0, 3),
      coach: inTime && visual ? (look.expressive ? '' : 'Usable. Next time let the feeling show more in your eyes and brows.') : reasons.slice(0, 2).join(' '),
    });
  } catch (error) {
    logger.warn({ err: error, captureId, partIndex }, 'capture take check failed');
    await setTake(captureId, partIndex, { ...take, status: 'REDO', coach: 'We could not read that recording. Please record the part again.', checkedAt: new Date().toISOString() });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The director's review of the whole session: approve it, or ask for some parts again (new link). */
async function reviewCapture(captureId: string): Promise<void> {
  const row = await byId(captureId);
  if (row.status !== 'REVIEWING') return;
  const shown: { key: string; part: number; line: number }[] = [];
  const summary: string[] = [];
  for (const part of row.parts) {
    const take = row.takes[String(part.index)];
    if (!take?.frames?.length) continue;
    const picks = (take.best?.length ? take.best : [0]).slice(0, 2);
    for (const line of picks) if (take.frames[line]) shown.push({ key: take.frames[line]!, part: part.index, line });
    summary.push(
      `Part ${part.index} (${part.lines.length} lines): in time ${Math.round((take.sync?.agreement ?? 0) * 100)}%, voice heard ${Math.round((take.sync?.coverage ?? 0) * 100)}%, ${take.sync?.lag && Math.abs(take.sync.lag) > 0.2 ? `${take.sync.lag.toFixed(2)} s ${take.sync.lag > 0 ? 'late' : 'early'}` : 'on time'}; ` +
        `face ${take.look?.frontal ? 'front-on' : 'turned'}, ${take.look?.expressive ? 'expressive' : 'reserved'}. Line notes: ${(take.lineNotes ?? []).join(' | ')}`,
    );
  }
  const images = shown.slice(0, 18);
  const blocks = await Promise.all(images.map((item) => photoBlock(item.key)));
  const { data } = await parse(
    'music-video',
    ReviewSchema,
    `You are ${env.BOT_NAME}, the music-video director, approving a singer's performance capture. It will guide the lip-synced singing shots (expression and lip movement only; their look comes from casting photos). ` +
      'Approve unless a part would mislead those shots (unreadable mouth, flat or wrong delivery, out of time). Ask again only for parts that truly need it, with a clear reason and how to sing it.',
    [
      { type: 'text', text: summary.join('\n') },
      ...images.flatMap((item, index) => [{ type: 'text' as const, text: `Frame ${index}: part ${item.part}, line ${item.line + 1}` }, blocks[index]!]),
    ],
  );
  const retakes = data.verdict === 'RETAKES' ? data.retakes.filter((item) => row.parts.some((part) => part.index === item.part)) : [];
  const review: Review = { verdict: retakes.length ? 'RETAKES' : 'APPROVE', summary: data.summary, retakes, profile: data.profile, at: new Date().toISOString() };
  const merged = { ...((row.review as unknown as Record<string, unknown>) ?? {}), ...review };

  if (retakes.length) {
    for (const item of retakes) {
      const take = row.takes[String(item.part)];
      if (take) await setTake(row.id, item.part, { ...take, status: 'REDO', coach: `${item.reason} ${item.howTo}`.trim() });
    }
    await sql`UPDATE mv_captures SET review = ${json(merged)}, updated_at = now() WHERE id = ${row.id}`;
    if (row.rounds < AUTO_ROUNDS) {
      const token = await relink(row, retakes.map((item) => item.part), row.rounds + 1);
      await singerInvite(await byId(row.id), token, retakes.map((item) => ({ part: item.part, reason: item.reason })));
    } else {
      // Enough rounds by email: the creator decides (Resend from the project).
      await sql`UPDATE mv_captures SET status = 'RETAKES', token = NULL, previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END WHERE id = ${row.id}`;
    }
    return;
  }

  // Approved: the guide goes onto the character (stills copied out of the capture's folder).
  const characterFolder = `${keys.studio(row.workspaceId, row.projectId)}/characters/${row.characterId}/capture/`;
  const copy = async (key: string): Promise<string> => {
    const target = `${characterFolder}${randomUUID().slice(0, 8)}.jpg`;
    await copyObject(key, target);
    return target;
  };
  const lines: CharacterCapture['lines'] = [];
  for (const part of row.parts) {
    const take = row.takes[String(part.index)];
    if (!take?.frames) continue;
    for (const [index, line] of part.lines.slice(0, FRAMES_MAX).entries()) {
      if (take.frames[index]) lines.push({ text: line.text, still: await copy(take.frames[index]!), note: take.lineNotes?.[index] ?? '' });
    }
  }
  const stillKeys = data.stills.flatMap((index) => (images[index] ? [images[index]!.key] : [])).slice(0, 6);
  const stills = await Promise.all((stillKeys.length ? stillKeys : images.slice(0, 4).map((item) => item.key)).map(copy));
  const character = await sql<{ expressionKeys: string[] | null; capture: CharacterCapture | null }[]>`SELECT expression_keys, capture FROM mv_characters WHERE id = ${row.characterId}`;
  const earlier = character[0]?.capture ? new Set([...character[0].capture.lines.map((line) => line.still)]) : new Set<string>();
  // Real singing stills from the capture first; stills from uploaded videos keep the rest of the room.
  const expressionKeys = [...stills, ...(character[0]?.expressionKeys ?? []).filter((key) => !earlier.has(key) && !key.includes('/capture/'))].slice(0, 6);
  const capture: CharacterCapture = { captureId: row.id, at: new Date().toISOString(), lines };
  await sql`
    UPDATE mv_characters SET expression_keys = ${expressionKeys}::text[], performance = ${`From their performance capture: ${data.profile.trim()}`.slice(0, 1500)},
      capture = ${json(capture)}, updated_at = now()
    WHERE id = ${row.characterId}`;
  await sql`UPDATE mv_captures SET status = 'APPROVED', approved_at = now(), token = NULL, previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END,
    review = ${json(merged)}, updated_at = now() WHERE id = ${row.id}`;
  logger.info({ captureId: row.id, lines: lines.length }, 'performance capture approved');

  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { email: true } });
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  const [named] = await sql<{ name: string }[]>`SELECT name FROM mv_characters WHERE id = ${row.characterId}`;
  if (owner?.email) {
    await sendMail(
      owner.email,
      captureDoneMail({
        singer: row.singerName,
        character: named?.name ?? row.singerName,
        project: project?.title ?? 'your music video',
        summary: data.summary,
        url: `${env.WEB_APP_URL}/dashboard/music-video/${row.projectId}#performance-capture`,
      }),
    ).catch((error: unknown) => logger.warn({ err: error, captureId: row.id }, 'capture done email not sent'));
  }
}
