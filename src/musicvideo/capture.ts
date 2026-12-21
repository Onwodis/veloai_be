/**
 * Performance capture: the lead singer's real expressions and lip movement, recorded on a link.
 *
 * The creator sends the singer a link by email (one link at a time). The link's 2 hours are only the
 * window for recording the singing guide, never a limit on the project: the checks, the director's
 * review and everything made from it afterwards take as long as they take. On it, with no
 * account, the singer records themselves on camera singing along to the song, part by part (consecutive
 * lines, up to ~30 s each), coached by the director on the parts that need care (fast lines, ad-libs,
 * pidgin, held notes). Every part is checked as soon as it is sent:
 *
 *   in time     the singer's voice against when each word is heard (capturePlan.voicingMatch):
 *               how well and how late or early, and whether the song is leaking into the mic
 *   the mouth   the singer's face is read in their browser as they sing (jaw, lips rounded or
 *               pressed, smile, ~20 times a second): the lips' own timing against the words
 *               (capturePlan.mouthMatch, no microphone needed), mumbled lines named word by word,
 *               and each line's still taken at its clearest mouth shape, not just mid-line
 *   on camera   those frames, read by the director: one face, front-on, lit, mouth clear,
 *               really singing; plus what the face does on each line
 *
 * A part that fails is sung again on the spot, with the reason. When every part passes, the director
 * reviews the whole session. Approved: the character gets singing stills (expression_keys), how this
 * person sings (performance) and a still + note per sung line (mv_characters.capture), with the
 * measured mouth shapes per line and how wide they sing (which sets how much the lip-sync engine moves
 * the face), and whoever started it is emailed.
 *
 * Lyric fixes: the singer can correct a line's words on the page. Their part uses the fix at once;
 * whoever started the capture gets an in-app notice and an email, and applies it to the song's
 * lyrics (or dismisses it) from the project. Not approved: a new link for the parts to redo is emailed and the old one
 * stops working.
 *
 * Only ever a guide for expression and lip movement: the look on screen (face, styling, wardrobe,
 * light, place) comes from the casting photos and the scene, never from these recordings.
 *
 * Two kinds of link, for any cast member: SING (the above) and VIBE (vibe.ts: them moving to the whole
 * song, full body; it gives the character how they move, their body readings and a motion reference
 * for each scene). One open link of each kind per character.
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
import { captureDoneMail, captureInviteMail, captureLyricFixMail } from '../services/mail/templates.js';
import { completeFromStorage, copyObject, deleteObject, deletePrefix, downloadToFile, getObjectStream, headObject, keys, presignPut, readUrl, startRelayMultipart, uploadBuffer, uploadFile } from '../services/storage.service.js';
import { notify } from '../notices/service.js';
import { parse, photoBlock } from '../studio/director.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import type { AssetRow } from '../studio/types.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { arrangedLyricRows } from './lyricVideo.js';
import { expectedVoicing, isWall, lineDensity, lineFaces, lineMouths, lineTimings, motionProfile, mouthActivity, mouthMatch, planParts, replacePhrase, singerLines, voicedFrames, voicingMatch, type CaptureLine, type CapturePart, type CharacterCapture, type LineFace, type LineMouth, type LineTiming, type MotionProfile, type MouthSync, type MouthTrack } from './capturePlan.js';
export type { CharacterCapture } from './capturePlan.js';
import { access, charged, load, loadCharacter, updateLyrics } from './service.js';
import { songContext } from './songmap.js';
import { acceptLightUpload, ensureLightCopy, isConverting, lightPreparing, LIGHT_MAX, lightKeyFor, lightOf, needsLight, playableKey, queueLightCopy } from './lightSong.js';
import { assertStorage } from '../storage/service.js';
import { applyVibe, checkVibeTake, planVibeParts, poseSchema, reviewVibe, VIBE_GENERAL, type CharacterVibe, type PoseTrack, type VibeTake } from './vibe.js';

/** How long a link stays open (2 hours: room to set up, sing every part and redo a few). */
export const LINK_MINUTES = 120;
/** "2 hours", "90 minutes": the window in words. */
export const windowWords = (minutes = LINK_MINUTES): string => (minutes % 60 === 0 ? `${minutes / 60} hour${minutes === 60 ? '' : 's'}` : `${minutes} minutes`);
/** A part recorded just before the window closed can still be sent (and the session finished) this long after. */
export const SEND_GRACE_MINUTES = 10;
/** Links the director sends on its own for retakes; after that the creator resends. */
const AUTO_ROUNDS = 4;
const UPLOAD_GRANTS = 80;
const TAKE_MAX = 300 * 1024 ** 2;
/** A recording is sent in parts this big (the smallest the storage allows): short requests a phone finishes, each retried alone. */
const TAKE_CHUNK = 5 * 1024 ** 2;
const VIDEO_TYPES = ['video/webm', 'video/mp4', 'video/quicktime', 'video/x-matroska'];
/** Mic level frames per second (20 ms). */
const RATE = 50;
/** Frames read per part (one per line, at its clearest mouth shape, else mid-line). */
const FRAMES_MAX = 10;
/** Mouth samples a part may send (~20 a second, well over the longest part). */
const MOUTH_SAMPLES = 2400;
/** The creator's email about lyric fixes waits this long, so a few fixes in a row make one email. */
const FIX_EMAIL_DELAY_MS = 3 * 60_000;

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
  /**
   * Per line (same order as the part's lines): recorded and good enough to guide the shots. A take is
   * never sent back for a gap: what it has is kept, a line missing here can come from another part
   * with the same words, and only lines no part has are asked for, once the whole session is in.
   */
  usable?: boolean[] | undefined;
  /** For the singer: what to change (when REDO). */
  coach?: string | undefined;
  checkedAt?: string | undefined;
  /** The face read in the browser while they sang (JSON in R2), and what it showed. */
  mouthKey?: string | undefined;
  mouth?: { sync: MouthSync; lines: Omit<LineMouth, 'words'>[] } | undefined;
  /** Each line's own timing (same order as the part's lines), from the lips when readable, else the voice. */
  timing?: LineTiming[] | undefined;
  /** The head, eyes and brows on each line and over the take (newer pages send the head series). */
  face?: { lines: LineFace[]; motion: MotionProfile | null } | undefined;
  /** VIBE: the body read in the browser (JSON in R2) and what the part showed. */
  poseKey?: string | undefined;
  vibe?: VibeTake | undefined;
}

/** A singer's correction to a line's words (mv_captures.lyric_fixes). */
export interface LyricFix {
  id: string;
  part: number;
  line: number;
  /** Song time of the line (finds it in the project's lyrics). */
  start: number;
  /** The project's lyrics line the phrase is part of (fixes made on phrases; older fixes: none). */
  source?: number | null;
  before: string;
  after: string;
  at: string;
  status: 'NEW' | 'APPLIED' | 'DISMISSED';
  emailed: boolean;
}

interface Review {
  verdict: 'APPROVE' | 'RETAKES';
  summary: string;
  retakes: { part: number; reason: string; howTo: string }[];
  profile: string;
  at: string;
}

export type CaptureKind = 'SING' | 'VIBE';

interface CaptureRow {
  id: string;
  kind: CaptureKind;
  /** VIBE: what they told the page about their body. SING: faceOnly (a face-and-feeling capture, no lip sync). */
  body: { heightCm?: number; faceOnly?: boolean } | null;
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
  lyricFixes: LyricFix[];
  reviewingAt: Date | null;
  approvedAt: Date | null;
  /** The creator's own say (migration 073): over the director's verdict. */
  ownerVerdict: 'APPROVED' | 'UNAPPROVED' | null;
  ownerAt: Date | null;
  ownerNote: string | null;
  /** What an unapproved capture had given the character, kept to put straight back. */
  applied: AppliedSnapshot | null;
  createdAt: Date;
}

/** What a capture gave its character (taken off on "unapprove", put back on "approve"). */
interface AppliedSnapshot {
  capture?: CharacterCapture | null;
  expressionKeys?: string[];
  performance?: string | null;
  vibe?: CharacterVibe | null;
  signatureMoves?: string | null;
}

/* ------------------------------------------------------------------ schemas */

export const startSchema = z.strictObject({
  singerName: z.string().trim().min(2).max(120),
  singerEmail: z.email().max(200),
  message: z.string().trim().max(600).default(''),
  kind: z.enum(['SING', 'VIBE']).default('SING'),
  /**
   * SING for someone who does not sing on screen (the mother, a love interest, a dancer): their face,
   * expressions, head and neck to the song. No lip-sync checks; they may sing, mouth along, hum or just feel it.
   */
  faceOnly: z.boolean().default(false),
});
export const consentSchema = z.strictObject({ name: z.string().trim().min(2).max(120), heightCm: z.number().int().min(100).max(240).optional() });
export const uploadSchema = z.strictObject({ contentType: z.string().trim().min(1).max(100), size: z.number().int().positive() });
const unit = z.array(z.number().min(0).max(1)).max(MOUTH_SAMPLES);
const degrees = z.array(z.number().min(-180).max(180)).max(MOUTH_SAMPLES);
/** The face read in the browser while the part was sung (capturePlan.MouthTrack). */
const mouthSchema = z
  .strictObject({
    t: z.array(z.number().min(0).max(400_000)).max(MOUTH_SAMPLES),
    open: unit,
    round: unit,
    closed: unit,
    smile: unit,
    brow: unit,
    face: unit,
    // The head (degrees) and the rest of the face: newer pages send them.
    yaw: degrees.optional(),
    pitch: degrees.optional(),
    roll: degrees.optional(),
    blink: unit.optional(),
    frown: unit.optional(),
    squint: unit.optional(),
  })
  .refine(
    (track) => [track.open, track.round, track.closed, track.smile, track.brow, track.face, track.yaw, track.pitch, track.roll, track.blink, track.frown, track.squint].every((series) => series === undefined || series.length === track.t.length),
    'Every face series needs one value per sample.',
  );
export const doneSchema = z.strictObject({
  key: z.string().min(1).max(600),
  offsetMs: z.number().min(0).max(15_000),
  contentType: z.string().trim().min(1).max(100),
  mouth: mouthSchema.optional(),
  /** VIBE: the body read in the browser while they moved (vibe.PoseTrack). */
  pose: poseSchema.optional(),
  /** Sent in parts (captureUpload's `multipart`): the parts to join. */
  uploadId: z.string().min(1).max(1024).optional(),
  parts: z.array(z.strictObject({ partNumber: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) })).max(10_000).optional(),
});
export const lineFixSchema = z.strictObject({ text: z.string().trim().min(1).max(300) });
export const fixDecisionSchema = z.strictObject({ action: z.enum(['apply', 'dismiss']) });
export const decideSchema = z.strictObject({ action: z.enum(['approve', 'unapprove']), note: z.string().trim().max(600).optional() });
export const retakeSchema = z.strictObject({ note: z.string().trim().max(600).optional() });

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

/** A face-and-feeling capture: their face, expressions, head and neck to the song, never judged on lip sync. */
const faceOnly = (row: Pick<CaptureRow, 'kind' | 'body'>): boolean => row.kind === 'SING' && Boolean(row.body?.faceOnly);
const FACE_GENERAL = [
  'You do not have to sing: mouth along, hum or simply feel the song. We are recording your face, not your voice.',
  'Let your face tell the story: eyes, brows, a smile, a laugh, a look away and back, real feeling on the big moments.',
  'Move your head and neck with the music: nods on the beat, tilts on the long notes, turn to each side and back to the camera.',
];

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
    // Turned down by the old length check (a phone recording carries no duration, read as 0 s): checked again properly.
    if (take.status === 'REDO' && take.coach?.startsWith('The recording stopped early') && !running.has(`${row.id}:${index}`) && (row.status === 'OPEN' || row.status === 'EXPIRED' || row.status === 'RETAKES')) {
      void setTake(row.id, Number(index), { ...take, status: 'CHECKING', at: new Date().toISOString() })
        .then(() => background(`${row.id}:${index}`, () => evaluateTake(row.id, Number(index))))
        .catch((error: unknown) => logger.warn({ err: error, captureId: row.id }, 'old take not re-checked'));
    }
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
      kind: row.kind,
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
    return {
      index: part.index,
      from: part.from,
      to: part.to,
      lines: part.lines.length,
      words: part.lines.map((line) => line.text),
      status: take?.status ?? null,
      coach: take?.coach ?? null,
      attempts: take?.attempts ?? 0,
      // The recording itself, to watch (signed, short-lived).
      video: take?.key ? { key: take.key, contentType: take.contentType, at: take.at } : null,
      // The director's read of the take, for the creator: the scores, and line by line what it saw.
      analysis:
        take && take.status !== 'CHECKING' && take.checkedAt
          ? {
              checkedAt: take.checkedAt,
              lagSec: take.mouth?.sync.lag ?? take.sync?.lag ?? null,
              voice: take.sync ? { inTime: Math.round(take.sync.agreement * 100), heard: Math.round(take.sync.coverage * 100), songInMic: take.sync.bleed } : null,
              lips: take.mouth ? { inTime: Math.round(take.mouth.sync.agreement * 100), moving: Math.round(take.mouth.sync.coverage * 100), faceSeen: Math.round(take.mouth.sync.seen * 100), opens: Math.round(take.mouth.sync.articulation * 100) } : null,
              look: take.look ?? null,
              motion: take.face?.motion?.note ?? null,
              vibe: take.vibe ? { note: take.vibe.note, build: take.vibe.build } : null,
              lines: part.lines.map((line, index) => ({
                text: line.text,
                usable: take.usable ? Boolean(take.usable[take.usable.length === 1 && row.kind === 'VIBE' ? 0 : index]) : take.status === 'OK',
                note: take.lineNotes?.[index] ?? null,
                open: take.mouth?.lines[index] ? Math.round(take.mouth.lines[index]!.relative * 100) : null,
                mumbled: take.mouth?.lines[index]?.mumbled ?? false,
                timing: take.timing?.[index] && take.timing[index]!.coverage >= 0.4 ? Math.round(take.timing[index]!.lag * 100) / 100 : null,
                frameKey: take.frames?.[index] || null,
              })),
            }
          : null,
    };
  });
  const videos = await Promise.all(takes.map((take) => (take.video ? readUrl(take.video.key).catch(() => null) : Promise.resolve(null))));
  // Each line's still (what the director looked at), signed.
  const stills = await Promise.all(
    takes.map((take) => Promise.all((take.analysis?.lines ?? []).map((line) => (line.frameKey ? readUrl(line.frameKey).catch(() => null) : Promise.resolve(null))))),
  );
  const character = await sql<{ capture: CharacterCapture | null; expressionKeys: string[] | null; vibe: CharacterVibe | null }[]>`SELECT capture, expression_keys, vibe FROM mv_characters WHERE id = ${row.characterId}`;
  const applied = row.kind === 'SING' && character[0]?.capture?.captureId === row.id ? character[0].capture : null;
  const vibe = row.kind === 'VIBE' && character[0]?.vibe?.captureId === row.id ? character[0].vibe : null;
  const review = row.review && 'verdict' in row.review ? row.review : null;
  return {
    id: row.id,
    kind: row.kind,
    faceOnly: faceOnly(row),
    characterId: row.characterId,
    singerName: row.singerName,
    singerEmail: row.singerEmail,
    status: row.status === 'OPEN' && !open ? ('EXPIRED' as const) : row.status,
    url: open && row.token ? linkUrl(row.token) : null,
    expiresAt: open ? row.expiresAt!.toISOString() : null,
    rounds: row.rounds,
    askParts: row.askParts,
    parts: takes.map(({ video, analysis, ...take }, index) => ({
      ...take,
      video: video && videos[index] ? { url: videos[index]!, contentType: video.contentType, at: video.at } : null,
      analysis: analysis ? { ...analysis, lines: analysis.lines.map(({ frameKey: _frameKey, ...line }, lineIndex) => ({ ...line, still: stills[index]?.[lineIndex] ?? null })) } : null,
    })),
    // The creator's say, and whether the character uses this capture right now.
    ownerVerdict: row.ownerVerdict ?? null,
    ownerAt: row.ownerAt?.toISOString() ?? null,
    ownerNote: row.ownerNote ?? null,
    inUse: Boolean(applied || vibe),
    consentAt: row.consentAt?.toISOString() ?? null,
    review,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    // The singing stills the capture gave the character (what the singing shots now start from).
    stills: applied ? await Promise.all((character[0]?.expressionKeys ?? []).filter((key) => key.includes('/capture/')).map((key) => readUrl(key))) : [],
    lines: applied ? applied.lines.length : 0,
    // Measured from the singer's face (approved captures that were read in the browser).
    articulation: applied?.articulation ?? null,
    mouthLines: applied ? applied.lines.filter((line) => line.mouth).length : 0,
    // The singer's corrections to the words, waiting for a decision first.
    // VIBE approved: what the character now carries (how they move, their body) and full-body stills.
    vibe: vibe
      ? {
          moves: vibe.moves,
          heightCm: vibe.body.heightCm,
          heightSource: vibe.body.heightSource,
          build: vibe.body.build,
          level: vibe.motion?.level ?? null,
          motion: vibe.motion?.note ?? null,
          parts: vibe.parts.length,
          stills: await Promise.all(vibe.stills.map((key) => readUrl(key))),
        }
      : null,
    fixes: [...(row.lyricFixes ?? [])].sort((a, b) => Number(b.status === 'NEW') - Number(a.status === 'NEW') || b.at.localeCompare(a.at)).map(({ emailed: _emailed, ...fix }) => fix),
    createdAt: row.createdAt.toISOString(),
  };
}
export type CaptureView = Awaited<ReturnType<typeof ownerView>>;

export async function listCaptures(auth: AuthContext, workspaceId: string, projectId: string): Promise<CaptureView[]> {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const rows = await sql<CaptureRow[]>`SELECT DISTINCT ON (character_id, kind) * FROM mv_captures WHERE project_id = ${projectId} AND status <> 'CANCELED' ORDER BY character_id, kind, created_at DESC`;
  return Promise.all(rows.map(ownerView));
}

/**
 * The song a link of this kind plays: lip sync follows the original upload (the lyrics are timed on
 * it), vibe the mix (the song the scenes are cut on, so a scene's time is the recording's time).
 */
async function captureSongAsset(projectId: string, kind: CaptureKind, ids: { musicAssetId: string | null; originalSongId: string | null }): Promise<AssetRow | null> {
  const order = kind === 'VIBE' ? [ids.musicAssetId, ids.originalSongId] : [ids.originalSongId, ids.musicAssetId];
  const wanted = order.filter((id): id is string => Boolean(id));
  const assets = wanted.length ? await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ANY(${wanted}::uuid[]) AND project_id = ${projectId} AND status = 'READY'` : [];
  for (const id of wanted) {
    const found = assets.find((asset) => asset.id === id);
    if (found) return found;
  }
  return null;
}

/** The song the singer sings along to, and its timed lyrics. */
async function songFor(projectId: string, mv: { originalSongId: string | null; lyrics: { lines: { start: number; end: number; text: string }[]; words?: { w: string; s: number; e: number }[] | null } | null }, musicAssetId: string | null) {
  const song = await captureSongAsset(projectId, 'SING', { musicAssetId, originalSongId: mv.originalSongId });
  if (!song) throw AppError.badRequest('Upload the song first: the singer sings along to it.');
  const lines = mv.lyrics?.lines ?? [];
  if (!lines.some((line) => line.text.trim() && line.end > line.start)) throw AppError.badRequest('Add and time the lyrics first (Song & vision): each part of the capture follows the lines.');
  return { key: song.key, asset: song, seconds: song.meta.durationSec ?? Infinity, lines, words: mv.lyrics?.words ?? [] };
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

/* ------------------------------------------------------------------ light song */

export const songCheckSchema = z.object({ kind: z.enum(['SING', 'VIBE']).default('SING') });
export const lightUploadSchema = z.object({ assetId: z.uuid(), size: z.number().int().min(1).max(LIGHT_MAX) });
export const lightDoneSchema = z.object({ assetId: z.uuid() });
export const lightGenerateSchema = z.object({ assetId: z.uuid(), kind: z.enum(['SING', 'VIBE']).default('SING') });

/**
 * What the phone will download for a link of this kind, checked before the link is sent: the song,
 * its light MP3 copy (or that one is being made), and how the platform makes them (AUTO: in the
 * background; ASK: the creator uploads an MP3 version, optional).
 */
export async function captureSongCheck(auth: AuthContext, workspaceId: string, projectId: string, kind: CaptureKind) {
  await access(auth, workspaceId, false);
  const { project, mv } = await load(workspaceId, projectId);
  const song = await captureSongAsset(projectId, kind, { musicAssetId: project.musicAssetId, originalSongId: mv.originalSongId });
  const { capture: settings } = await getStudioSettings();
  if (!song) return { mode: settings.lightSong, song: null };
  const light = lightOf(song);
  const needed = needsLight(song);
  // AUTO: a song from before this existed (or one whose copy was never made) is converted now.
  if (settings.lightSong === 'AUTO' && needed && !light && !song.meta.lightFailed) void queueLightCopy(song.id);
  return {
    mode: settings.lightSong,
    song: {
      assetId: song.id,
      name: song.name,
      role: song.role,
      sizeBytes: Number(song.size),
      durationSec: song.meta.durationSec ?? null,
      /** True when the phone would download more than it needs (not an MP3, or a big one). */
      heavy: needed,
      light: light ? { sizeBytes: light.size, by: light.by } : null,
      converting: isConverting(song.id),
      failed: light ? null : (song.meta.lightFailed ?? null),
    },
  };
}

/** The creator's "Generate the MP3 for this link": made now on the server (the panel follows it until it is ready). */
export async function lightGenerate(auth: AuthContext, workspaceId: string, projectId: string, input: z.infer<typeof lightDoneSchema>, kind: CaptureKind) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const song = await lightSong(projectId, input.assetId);
  // A failed try is tried again on request.
  if (song.meta.lightFailed) await sql`UPDATE studio_assets SET meta = meta - 'lightFailed' WHERE id = ${song.id}`;
  void queueLightCopy(song.id, { force: true });
  return captureSongCheck(auth, workspaceId, projectId, kind);
}

/** Where the creator's MP3 version of the song goes (beside the song: it becomes its light copy). */
export async function lightUploadUrl(auth: AuthContext, workspaceId: string, projectId: string, input: z.infer<typeof lightUploadSchema>) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const song = await lightSong(projectId, input.assetId);
  await assertStorage(auth, input.size, 'the MP3 version');
  return { uploadUrl: await presignPut(lightKeyFor(song.key), 'audio/mpeg', LIGHT_MAX) };
}

/** The MP3 version is up: checked (an MP3, the song's length) and used by every link from now on. */
export async function lightUploadDone(auth: AuthContext, workspaceId: string, projectId: string, input: z.infer<typeof lightDoneSchema>) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  await acceptLightUpload(await lightSong(projectId, input.assetId));
  return { ok: true };
}

async function lightSong(projectId: string, assetId: string): Promise<AssetRow> {
  const [song] = await sql<AssetRow[]>`SELECT * FROM studio_assets WHERE id = ${assetId} AND project_id = ${projectId} AND role IN ('MUSIC', 'MIX') AND status = 'READY'`;
  if (!song) throw AppError.notFound('Song');
  return song;
}

/** Starts a capture for a character: plans the parts, coaches them, emails the singer the link. */
export async function startCapture(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, input: z.infer<typeof startSchema>) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  const character = await loadCharacter(projectId, characterId);
  const kind: CaptureKind = input.kind;
  let songKey: string;
  let songAsset: AssetRow;
  let plan: PartGuide[];
  let general: string[];
  const { costs } = await getStudioSettings();
  if (kind === 'VIBE') {
    // Moved to the mix (the song the scenes are cut on): a scene's time is the recording's time.
    const song = await captureSongAsset(projectId, 'VIBE', { musicAssetId: project.musicAssetId, originalSongId: mv.originalSongId });
    if (!song?.meta.durationSec) throw AppError.badRequest('Upload the song first: they move to it.');
    songAsset = song;
    const lines = (await songContext(projectId, { analyse: false }).catch(() => ({ lines: [] as CaptureLine[] }))).lines.map((line) => ({ text: line.text, start: line.start, end: line.end }));
    plan = planVibeParts(song.meta.durationSec, lines);
    if (!plan.length) throw AppError.badRequest('The song is too short for a vibe recording.');
    songKey = song.key;
    general = VIBE_GENERAL;
    await charged(auth, workspaceId, projectId, 'MV_CASTING', costs.mvCasting, `Music video · ${project.title.slice(0, 50)}: vibe capture for ${character.name}`, async () => null);
  } else {
    const song = await songFor(projectId, mv, project.musicAssetId);
    // The lyric video's line breaks when it is arranged, so the singer reads what the video shows.
    const arranged = await arrangedLyricRows(projectId).catch(() => null);
    const parts = planParts(song.lines, song.words ?? [], song.seconds, arranged);
    if (parts.length === 0) throw AppError.badRequest('No sung lines to record: time the lyrics first.');
    const guide = await charged(auth, workspaceId, projectId, 'MV_CASTING', costs.mvCasting, `Music video · ${project.title.slice(0, 50)}: performance capture for ${character.name}`, () =>
      coach(parts, { title: project.title, artist: mv.artistName, language: mv.lyrics?.language ?? null }),
    );
    songKey = song.key;
    songAsset = song.asset;
    plan = guide.parts;
    general = input.faceOnly ? [...FACE_GENERAL, ...guide.general.slice(0, 2)] : guide.general;
  }
  // Never a link that makes the phone download the big file (a WAV can take hours on mobile data):
  // the panel asks first (generate the MP3, or upload one), so this only stops an old page.
  if (!lightOf(songAsset) && needsLight(songAsset)) {
    throw AppError.conflict('This song needs an MP3 for the link first: generate one or upload your MP3 (the panel shows both), then send again.');
  }
  // One capture of each kind per character at a time: an earlier one still out is closed.
  await sql`UPDATE mv_captures SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now()
    WHERE project_id = ${projectId} AND character_id = ${characterId} AND kind = ${kind} AND status IN ('OPEN', 'REVIEWING', 'RETAKES', 'EXPIRED')`;
  const token = newToken();
  const [row] = await sql<CaptureRow[]>`
    INSERT INTO mv_captures (project_id, workspace_id, character_id, created_by, kind, singer_name, singer_email, message, token, expires_at, ask_parts, song_key, parts, review, body)
    VALUES (${projectId}, ${workspaceId}, ${characterId}, ${auth.userId}, ${kind}, ${input.singerName}, ${input.singerEmail.toLowerCase()}, ${input.message}, ${token},
      now() + make_interval(mins => ${LINK_MINUTES}), ${plan.map((part) => part.index)}::int[], ${songKey}, ${json(plan)}, ${json({ general })}, ${kind === 'SING' && input.faceOnly ? json({ faceOnly: true }) : null})
    RETURNING *`;
  await singerInvite(row!, token);
  logger.info({ projectId, characterId, kind, parts: plan.length }, 'capture link sent');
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
  if (row.status === 'REVIEWING') throw AppError.badRequest(`${env.BOT_NAME} is reviewing it right now: delete it once the review is in (a minute or two).`);
  // In use (approved): taken off the character first, so its shots go back to what they had.
  const snapshot = row.status === 'APPROVED' ? await takeOff(row) : null;
  await sql`UPDATE mv_captures SET status = 'CANCELED', applied = NULL, previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now() WHERE id = ${captureId}`;
  // Every file it made goes: the raw recordings, and the stills / clips copied onto the character.
  const given = [snapshot, row.applied].filter((item): item is AppliedSnapshot => Boolean(item));
  const stills = [...new Set(given.flatMap((item) => [...(item.capture?.lines.map((line) => line.still) ?? []), ...(item.expressionKeys ?? [])]))].filter((key) => key.includes(`/characters/${row.characterId}/capture/`));
  const characterVibe = `${keys.studio(row.workspaceId, row.projectId)}/characters/${row.characterId}/vibe/${row.id.slice(0, 8)}/`;
  await Promise.all([
    deletePrefix(folder(row)),
    ...(row.kind === 'VIBE' ? [deletePrefix(characterVibe)] : []),
    ...stills.map((key) => deleteObject(key)),
  ]).catch((error: unknown) => logger.warn({ err: error, captureId }, 'capture files not all deleted'));
  logger.info({ captureId, kind: row.kind, approved: row.status === 'APPROVED', stills: stills.length }, 'capture and its files deleted by the creator');
  return listCaptures(auth, workspaceId, projectId);
}

/**
 * The creator's own say, over the director's, at any time:
 *   approve    approved before (and unapproved since): what it gave the character goes straight back.
 *              Not approved yet: every part needs a checked recording; the director's review then runs
 *              and approves it (its notes kept, nothing asked again) and the character gets it.
 *   unapprove  the character stops using it (its capture, singing stills and performance note, or its
 *              vibe, are taken off and kept here); the recordings stay to watch, approve again or redo.
 */
export async function decideCapture(auth: AuthContext, workspaceId: string, projectId: string, captureId: string, input: z.infer<typeof decideSchema>) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await byId(captureId);
  if (row.projectId !== projectId) throw AppError.notFound('Performance capture');
  if (row.status === 'CANCELED') throw AppError.badRequest('This capture was cancelled and its recordings deleted.');
  if (row.status === 'REVIEWING') throw AppError.badRequest(`${env.BOT_NAME} is reviewing it right now: decide once the review is in (a minute or two).`);
  const note = input.note?.trim() || null;
  if (input.action === 'unapprove') {
    if (row.status === 'APPROVED') {
      const snapshot = await takeOff(row);
      await sql`UPDATE mv_captures SET owner_verdict = 'UNAPPROVED', owner_at = now(), owner_note = ${note}, applied = ${snapshot ? json(snapshot) : row.applied ? json(row.applied) : null}, updated_at = now() WHERE id = ${row.id}`;
    } else {
      await sql`UPDATE mv_captures SET owner_verdict = 'UNAPPROVED', owner_at = now(), owner_note = ${note}, updated_at = now() WHERE id = ${row.id}`;
    }
    logger.info({ captureId: row.id, kind: row.kind }, 'capture unapproved by the creator');
    return listCaptures(auth, workspaceId, projectId);
  }
  if (row.status === 'APPROVED') {
    if (row.ownerVerdict === 'UNAPPROVED' && row.applied) await putBack(row, row.applied);
    await sql`UPDATE mv_captures SET owner_verdict = 'APPROVED', owner_at = now(), owner_note = ${note}, applied = NULL, updated_at = now() WHERE id = ${row.id}`;
    logger.info({ captureId: row.id, kind: row.kind }, 'capture approved by the creator');
    return listCaptures(auth, workspaceId, projectId);
  }
  // Not approved by the director (yet): every part needs a recording that has been checked.
  const missing = row.parts.filter((part) => {
    const take = row.takes[String(part.index)];
    return !take || take.status === 'CHECKING';
  });
  if (missing.length) {
    throw AppError.badRequest(`Part ${missing.map((part) => part.index + 1).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no checked recording yet: there is nothing to approve for ${missing.length === 1 ? 'it' : 'them'}.`);
  }
  const [moved] = await sql<{ id: string }[]>`
    UPDATE mv_captures SET owner_verdict = 'APPROVED', owner_at = now(), owner_note = ${note}, status = 'REVIEWING', reviewing_at = now(),
      previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now()
    WHERE id = ${row.id} AND status IN ('OPEN', 'RETAKES', 'EXPIRED') RETURNING id`;
  if (!moved) throw AppError.conflict('The capture changed meanwhile: look again.');
  // Every recording counts now (a take the check sent back included): the review approves it.
  for (const part of row.parts) {
    const take = row.takes[String(part.index)];
    if (take && take.status === 'REDO') await setTake(row.id, part.index, { ...take, status: 'OK' });
  }
  background(`${row.id}:review`, () => reviewCapture(row.id));
  logger.info({ captureId: row.id, kind: row.kind }, 'capture approved by the creator before the director');
  return listCaptures(auth, workspaceId, projectId);
}

/** A part sent back by the creator: the link reopens for it (2 hours) and the person is emailed why. */
export async function retakePart(auth: AuthContext, workspaceId: string, projectId: string, captureId: string, partIndex: number, input: z.infer<typeof retakeSchema>) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await byId(captureId);
  if (row.projectId !== projectId) throw AppError.notFound('Performance capture');
  if (row.status === 'CANCELED') throw AppError.badRequest('This capture was cancelled. Send a new link.');
  if (row.status === 'REVIEWING') throw AppError.badRequest(`${env.BOT_NAME} is reviewing it right now: ask again in a minute or two.`);
  if (!row.parts.some((part) => part.index === partIndex)) throw AppError.notFound('Part');
  const reason = input.note?.trim() || 'The creator would like this part sung again.';
  const take = row.takes[String(partIndex)];
  if (take) await setTake(row.id, partIndex, { ...take, status: 'REDO', coach: reason });
  // Still open: the part joins what the link asks for. Else a new link (the approved capture stays in use until the new review).
  const open = row.status === 'OPEN' && isOpen(row);
  const ask = [...new Set([...(open ? row.askParts : []), partIndex])].sort((a, b) => a - b);
  const token = await relink(row, ask, row.rounds + 1);
  await sql`UPDATE mv_captures SET owner_verdict = NULL, owner_at = now(), owner_note = ${input.note?.trim() || null}, updated_at = now() WHERE id = ${row.id}`;
  await singerInvite(await byId(row.id), token, [{ part: partIndex, reason }]);
  logger.info({ captureId: row.id, part: partIndex }, 'capture part sent back by the creator');
  return listCaptures(auth, workspaceId, projectId);
}

/** The director approved one the creator had unapproved: it is applied, then taken off again (kept to put back). */
async function honourOwner(captureId: string): Promise<void> {
  const row = await byId(captureId);
  if (row.ownerVerdict !== 'UNAPPROVED') return;
  const snapshot = await takeOff(row);
  if (snapshot) await sql`UPDATE mv_captures SET applied = ${json(snapshot)}, updated_at = now() WHERE id = ${row.id}`;
}

/** Takes what this capture gave the character off it; returns what was taken (to put back). */
async function takeOff(row: CaptureRow): Promise<AppliedSnapshot | null> {
  const [character] = await sql<{ capture: CharacterCapture | null; expressionKeys: string[] | null; performance: string | null; vibe: CharacterVibe | null; attributes: Record<string, unknown> | null }[]>`
    SELECT capture, expression_keys, performance, vibe, attributes FROM mv_characters WHERE id = ${row.characterId}`;
  if (!character) return null;
  if (row.kind === 'VIBE') {
    if (character.vibe?.captureId !== row.id) return null;
    const attributes = { ...(character.attributes ?? {}) };
    const moves = typeof attributes['signatureMoves'] === 'string' ? attributes['signatureMoves'] : null;
    // Their moves came from this vibe: they go with it (height and build are facts about the person, kept).
    if (moves && moves === character.vibe.moves.slice(0, 300)) delete attributes['signatureMoves'];
    await sql`UPDATE mv_characters SET vibe = NULL, attributes = ${json(attributes)}, updated_at = now() WHERE id = ${row.characterId}`;
    return { vibe: character.vibe, signatureMoves: moves };
  }
  if (character.capture?.captureId !== row.id) return null;
  const stills = (character.expressionKeys ?? []).filter((key) => key.includes('/capture/'));
  const performance = character.performance?.startsWith('From their performance capture:') ? character.performance : null;
  await sql`
    UPDATE mv_characters SET capture = NULL, expression_keys = ${(character.expressionKeys ?? []).filter((key) => !key.includes('/capture/'))}::text[],
      performance = ${performance ? null : character.performance}, updated_at = now()
    WHERE id = ${row.characterId}`;
  return { capture: character.capture, expressionKeys: stills, performance };
}

/** Puts back what an unapproved capture had given the character. */
async function putBack(row: CaptureRow, snapshot: AppliedSnapshot): Promise<void> {
  const [character] = await sql<{ expressionKeys: string[] | null; performance: string | null; attributes: Record<string, unknown> | null }[]>`
    SELECT expression_keys, performance, attributes FROM mv_characters WHERE id = ${row.characterId}`;
  if (!character) return;
  if (row.kind === 'VIBE') {
    if (!snapshot.vibe) return;
    const attributes = { ...(character.attributes ?? {}) };
    if (snapshot.signatureMoves && !attributes['signatureMoves']) attributes['signatureMoves'] = snapshot.signatureMoves;
    await sql`UPDATE mv_characters SET vibe = ${json(snapshot.vibe)}, attributes = ${json(attributes)}, updated_at = now() WHERE id = ${row.characterId}`;
    return;
  }
  if (!snapshot.capture) return;
  // Its singing stills first again (any newer capture's stills make way: one capture is used at a time).
  const keysNow = (character.expressionKeys ?? []).filter((key) => !key.includes('/capture/'));
  const expressionKeys = [...(snapshot.expressionKeys ?? []), ...keysNow].slice(0, 6);
  await sql`
    UPDATE mv_characters SET capture = ${json(snapshot.capture)}, expression_keys = ${expressionKeys}::text[],
      performance = ${snapshot.performance ?? character.performance}, updated_at = now()
    WHERE id = ${row.characterId}`;
}

/* ------------------------------------------------------------------ the singer (public) */

async function byToken(token: string): Promise<CaptureRow | { replaced: true; next: string | null }> {
  const [row] = await sql<CaptureRow[]>`SELECT * FROM mv_captures WHERE token = ${token}`;
  if (row) return row;
  // The same capture (same person) has a newer link: the page moves to it (never to another capture's link).
  const [old] = await sql<{ id: string; token: string | null; status: string }[]>`SELECT id, token, status FROM mv_captures WHERE ${token} = ANY(previous_tokens) LIMIT 1`;
  if (old) return { replaced: true, next: old.status === 'OPEN' && old.token ? old.token : null };
  throw AppError.notFound('Recording link');
}

/** The link, open for recording (`sending`: also in the grace after the window, to send what was recorded in time). */
async function openRow(token: string, sending = false): Promise<CaptureRow> {
  const row = await byToken(token);
  if ('replaced' in row) throw AppError.conflict('This link was replaced by a newer one: check your email for the latest link.');
  if (!isOpen(row, sending ? SEND_GRACE_MINUTES : 0)) {
    throw AppError.conflict(
      row.status === 'OPEN' ? `The ${windowWords()} for recording the singing guide are over. Ask for a new link: the parts that passed are kept.` : 'This link is closed.',
    );
  }
  return row;
}

/**
 * Links sent before captures were planned as sung phrases showed whole verses as one line: a part
 * nothing was recorded or corrected on yet is re-cut into phrases (same part, same span), once.
 */
async function asPhrases(row: CaptureRow): Promise<CaptureRow> {
  if (row.status !== 'OPEN' || row.kind === 'VIBE') return row;
  const touched = new Set((row.lyricFixes ?? []).map((fix) => fix.part));
  const redo = row.parts.filter((part) => !row.takes[String(part.index)] && !touched.has(part.index) && part.lines.some(isWall));
  if (!redo.length) return row;
  const [mv] = await sql<{ lyrics: { lines: { start: number; end: number; text: string }[] } | null }[]>`SELECT lyrics FROM mv_projects WHERE project_id = ${row.projectId}`;
  const lyrics = mv?.lyrics?.lines ?? [];
  const arranged = await arrangedLyricRows(row.projectId).catch(() => null);
  // The lyrics line each old line was (closest start), so fixes still land in the right place.
  const sourceOf = (line: CaptureLine): number | null => {
    let best: number | null = null;
    for (const [index, item] of lyrics.entries()) if (Math.abs(item.start - line.start) < 0.5 && (best === null || Math.abs(item.start - line.start) < Math.abs(lyrics[best]!.start - line.start))) best = index;
    return best;
  };
  const parts = row.parts.map((part) => {
    if (!redo.includes(part)) return part;
    const own = part.lines.map((line) => ({ ...line, source: sourceOf(line) }));
    const sources = new Set(own.map((line) => line.source));
    // The lyric video's rows for this part's lines (inside the part's time), else its own phrases.
    const rows = (arranged ?? []).filter((item) => sources.has(item.source) && item.start >= part.from - 0.3 && item.end <= part.to + 0.3);
    return { ...part, lines: singerLines(own, [], rows.length ? rows : null) };
  });
  await sql`UPDATE mv_captures SET parts = ${json(parts)}, updated_at = now() WHERE id = ${row.id} AND status = 'OPEN'`;
  logger.info({ captureId: row.id, parts: redo.length }, 'capture lines re-cut into sung phrases');
  return { ...row, parts };
}

/**
 * The project's lyrics changed (a fix in the lyric video or the Lyrics editor): links already sent
 * show the new words, line breaks and timing in every part nothing was recorded or corrected on yet
 * (same part, its span widened when a line now runs past it). Recorded parts keep what was sung to.
 */
export async function followLyrics(projectId: string): Promise<number> {
  const rows = await sql<CaptureRow[]>`SELECT * FROM mv_captures WHERE project_id = ${projectId} AND kind = 'SING' AND status IN ('OPEN', 'RETAKES')`;
  if (!rows.length) return 0;
  const [mv] = await sql<{ lyrics: { lines: { start: number; end: number; text: string }[]; words?: { w: string; s: number; e: number }[] | null } | null }[]>`SELECT lyrics FROM mv_projects WHERE project_id = ${projectId}`;
  const lyrics = mv?.lyrics?.lines ?? [];
  if (!lyrics.some((line) => line.text.trim())) return 0;
  const words = mv?.lyrics?.words ?? [];
  const arranged = await arrangedLyricRows(projectId).catch(() => null);
  const shape = (lines: readonly CaptureLine[]): string => JSON.stringify(lines.map((line) => [line.text, +line.start.toFixed(2), +line.end.toFixed(2)]));
  let updated = 0;
  for (const row of rows) {
    const touched = new Set((row.lyricFixes ?? []).map((fix) => fix.part));
    let changed = false;
    const parts = row.parts.map((part, at) => {
      if (row.takes[String(part.index)] || touched.has(part.index)) return part;
      // This part's lines now: from its first sung line to the next part's (the count-in before a part is not its own).
      const firstOf = (item: (typeof row.parts)[number] | undefined): number | null => (item?.lines[0] ? Math.min(...item.lines.map((line) => line.start)) : null);
      const from = (firstOf(part) ?? part.from) - 0.3;
      const until = (firstOf(row.parts[at + 1]) ?? Number.POSITIVE_INFINITY) - 0.3;
      const own = lyrics.map((line, source) => ({ ...line, source })).filter((line) => line.text.trim() && line.start >= from && line.start < until);
      if (!own.length) return part;
      const sources = new Set(own.map((line) => line.source));
      const rowsHere = (arranged ?? []).filter((item) => sources.has(item.source) && item.start >= from && item.start < until);
      const lines = singerLines(own, words, rowsHere.length ? rowsHere : null);
      if (shape(lines) === shape(part.lines)) return part;
      changed = true;
      const last = Math.max(...lines.map((line) => line.end));
      return { ...part, lines, to: Math.max(part.to, +(last + 0.5).toFixed(2)) };
    });
    if (!changed) continue;
    await sql`UPDATE mv_captures SET parts = ${json(parts)}, updated_at = now() WHERE id = ${row.id} AND status IN ('OPEN', 'RETAKES')`;
    updated += 1;
  }
  if (updated) logger.info({ projectId, captures: updated }, 'capture links follow the new lyrics');
  return updated;
}

/**
 * The page asks every few seconds while a part is checked: the view is kept per link and rebuilt
 * only when the row changed (one small read per ask instead of the row, the project, the owner and
 * a signed URL). While a check or review runs it is rebuilt at least every two minutes, which is
 * what picks up a job a restart dropped (resume).
 */
const VIEW_TTL_MS = 4 * 60_000;
const views = new Map<string, { version: string; at: number; view: SingerView }>();
type SingerView = Awaited<ReturnType<typeof buildView>>;

/** What the singer's page shows. */
export async function publicCapture(token: string): Promise<SingerView & { songPreparing?: boolean }> {
  const [head] = await sql<{ updatedAt: Date; status: string; open: boolean; waiting: boolean; songKey: string }[]>`
    SELECT updated_at, status, song_key, (status = 'OPEN' AND expires_at > now() - ${SEND_GRACE_MINUTES} * interval '1 minute') AS open,
      (status = 'REVIEWING' OR EXISTS (SELECT 1 FROM jsonb_each(takes) AS take WHERE take.value->>'status' = 'CHECKING')) AS waiting
    FROM mv_captures WHERE token = ${token}`;
  if (!head) return buildView(token);
  const version = `${head.updatedAt.getTime()}:${head.status}:${head.open}:${head.waiting ? Math.floor(Date.now() / 120_000) : ''}`;
  // Never cached: the page waits on it before loading the song (the light MP3 being made, seconds).
  const songPreparing = head.open ? await lightPreparing(head.songKey).catch(() => false) : false;
  const kept = views.get(token);
  if (kept && kept.version === version && Date.now() - kept.at < VIEW_TTL_MS) return { ...kept.view, songPreparing };
  const view = await buildView(token);
  views.delete(token);
  views.set(token, { version, at: Date.now(), view });
  // The oldest go first (a Map keeps insertion order).
  while (views.size > 500) views.delete(views.keys().next().value!);
  return { ...view, songPreparing };
}

async function buildView(token: string) {
  const found = await byToken(token);
  if ('replaced' in found) return { status: 'REPLACED' as const, next: found.next };
  const row = await asPhrases(found);
  resume(row);
  const [project] = await sql<{ title: string; artistName: string | null }[]>`
    SELECT p.title, m.artist_name FROM studio_projects p LEFT JOIN mv_projects m ON m.project_id = p.id WHERE p.id = ${row.projectId}`;
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { displayName: true } });
  const status = row.status === 'OPEN' && !isOpen(row, SEND_GRACE_MINUTES) ? 'EXPIRED' : row.status;
  return {
    status,
    /** SING: lip sync (face, sung along); VIBE: moving to the song, full body. */
    kind: row.kind,
    /** VIBE: the height they gave (cm). */
    heightCm: row.body?.heightCm ?? null,
    project: { title: project?.title ?? 'Music video', artist: project?.artistName ?? '' },
    singer: row.singerName,
    from: owner?.displayName ?? env.APP_NAME,
    bot: env.BOT_NAME,
    message: row.message,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    /** The link's recording window (minutes), for the page's clock. */
    windowMinutes: LINK_MINUTES,
    consentAt: row.consentAt?.toISOString() ?? null,
    general: (row.review as unknown as { general?: string[] } | null)?.general ?? [],
    // The light MP3 copy when the song has one (what the page downloads first).
    songUrl: status === 'OPEN' ? await readUrl((await playableKey(row.songKey)).key) : null,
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
        // Lines the singer corrected (index in the part): the page marks them "sent to <from>".
        fixed: (row.lyricFixes ?? []).filter((fix) => fix.part === part.index && fix.status !== 'DISMISSED').map((fix) => fix.line),
        take: take
          ? {
              status: take.status,
              coach: take.coach ?? null,
              attempts: take.attempts,
              // Per line: the mouth as measured (for the page's line-by-line marks).
              mouth: take.mouth ? take.mouth.lines.map((line) => ({ relative: line.relative, mumbled: line.mumbled, note: line.note })) : null,
              lipSync: take.mouth ? Math.round(take.mouth.sync.agreement * 100) : null,
              // What the camera read of their head, eyes and feeling (shown with the result: the video copies it).
              feel: (row.kind === 'VIBE' ? [take.vibe?.motion?.note, take.vibe?.note].filter(Boolean).join(' ') : take.face?.motion?.note) || null,
              // Per line, when it was off the beat (for "how to sing it this time").
              offBeat: (take.timing ?? []).flatMap((item, line) => (item.coverage >= 0.4 && Math.abs(item.lag) >= 0.3 ? [{ line, seconds: Math.round(item.lag * 10) / 10 }] : [])),
            }
          : null,
      };
    }),
    /** The director's final review asked for these parts again (on this same link). */
    retakes:
      status === 'OPEN' && (row.review as unknown as Review | null)?.verdict === 'RETAKES'
        ? ((row.review as unknown as Review).retakes ?? []).filter((item) => row.takes[String(item.part)]?.status !== 'OK').map((item) => ({ part: item.part, reason: item.reason, howTo: item.howTo }))
        : [],
  };
}

/** The song, through the API (same CORS as every call): the page decodes it to play it loud and sample-exact. */
export async function captureSong(token: string) {
  const row = await openRow(token, true);
  // The light MP3 copy; a song still without one gets it now (seconds on the server, not hours on a phone).
  // (The page waits for it first; this short wait covers a page that did not, under its 20 s stall limit.)
  await ensureLightCopy(row.songKey, 15_000);
  const playable = await playableKey(row.songKey);
  const object = (playable.light ? await getObjectStream(playable.key) : null) ?? (await getObjectStream(row.songKey));
  if (!object) throw AppError.notFound('Song');
  return object;
}

/**
 * The singer corrects a line's words. Their part follows the fix at once (the checks read the new
 * words); whoever started the capture is told (in-app now, one email for a few fixes in a row) and
 * applies it to the song's lyrics or dismisses it.
 */
export async function captureLineFix(token: string, partIndex: number, lineIndex: number, text: string) {
  const row = await openRow(token, true);
  if (!row.askParts.includes(partIndex)) throw AppError.badRequest('This link does not ask for that part.');
  const part = row.parts.find((item) => item.index === partIndex);
  const line = part?.lines[lineIndex];
  if (!part || !line) throw AppError.notFound('Line');
  const after = text.replace(/\s+/g, ' ').trim();
  if (after === line.text) return publicCapture(token);
  const fixes = row.lyricFixes ?? [];
  if (fixes.filter((fix) => fix.status === 'NEW').length >= 40) throw AppError.badRequest('That is a lot of corrections: ask the person who sent the link to fix the lyrics first.');
  // The original words (a second fix to the same line keeps what the song's lyrics say).
  const earlier = fixes.find((fix) => fix.part === partIndex && fix.line === lineIndex && fix.status === 'NEW');
  const fix: LyricFix = { id: randomUUID(), part: partIndex, line: lineIndex, start: line.start, source: line.source ?? null, before: earlier?.before ?? line.text, after, at: new Date().toISOString(), status: 'NEW', emailed: false };
  const nextFixes = [...fixes.filter((item) => item !== earlier), fix];
  const parts = row.parts.map((item) => (item.index === partIndex ? { ...item, lines: item.lines.map((each, index) => (index === lineIndex ? retimeLine(each, after) : each)) } : item));
  await sql`UPDATE mv_captures SET parts = ${json(parts)}, lyric_fixes = ${json(nextFixes)}, updated_at = now() WHERE id = ${row.id}`;
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  await notify(row.createdBy, {
    kind: 'LYRIC_FIX',
    title: `${row.singerName} corrected a lyric`,
    body: `“${fix.before}” → “${fix.after}” (part ${partIndex + 1} of “${project?.title ?? 'your music video'}”). Apply it to the song's lyrics or dismiss it in Performance capture.`,
    link: `/dashboard/music-video/${row.projectId}#performance-capture`,
    data: { captureId: row.id, fixId: fix.id },
  });
  scheduleFixEmail(row.id);
  logger.info({ captureId: row.id, part: partIndex, line: lineIndex }, 'capture lyric fix');
  return publicCapture(token);
}

/** The line with new words: same timing; word timings kept when the count matches, else spread over the line. */
export function retimeLine(line: CaptureLine, text: string): CaptureLine {
  const words = text.split(/\s+/).filter(Boolean);
  if (!line.words?.length) return { ...line, text };
  if (line.words.length === words.length) return { ...line, text, words: line.words.map((word, index) => ({ ...word, w: words[index]! })) };
  const from = line.words[0]!.s;
  const to = Math.max(from + 0.1, line.words.at(-1)!.e);
  const step = (to - from) / Math.max(1, words.length);
  return { ...line, text, words: words.map((w, index) => ({ w, s: from + step * index, e: from + step * (index + 1) })) };
}

/** One email for the fixes that arrive close together (in-process; the in-app notice is always saved). */
const fixEmails = new Map<string, NodeJS.Timeout>();
function scheduleFixEmail(captureId: string): void {
  if (fixEmails.has(captureId)) return;
  fixEmails.set(
    captureId,
    setTimeout(() => {
      fixEmails.delete(captureId);
      void sendFixEmail(captureId).catch((error: unknown) => logger.warn({ err: error, captureId }, 'lyric fix email not sent'));
    }, FIX_EMAIL_DELAY_MS),
  );
}

async function sendFixEmail(captureId: string): Promise<void> {
  const row = await byId(captureId);
  const waiting = (row.lyricFixes ?? []).filter((fix) => fix.status === 'NEW' && !fix.emailed);
  if (!waiting.length) return;
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { email: true } });
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  if (owner?.email) {
    await sendMail(
      owner.email,
      captureLyricFixMail({
        singer: row.singerName,
        project: project?.title ?? 'your music video',
        fixes: waiting.map((fix) => ({ part: fix.part, before: fix.before, after: fix.after })),
        url: `${env.WEB_APP_URL}/dashboard/music-video/${row.projectId}#performance-capture`,
      }),
    );
  }
  const ids = new Set(waiting.map((fix) => fix.id));
  // Read again: a fix may have landed while the email went out.
  const fresh = await byId(captureId);
  await sql`UPDATE mv_captures SET lyric_fixes = ${json((fresh.lyricFixes ?? []).map((fix) => (ids.has(fix.id) ? { ...fix, emailed: true } : fix)))} WHERE id = ${captureId}`;
}

/** The creator applies a singer's fix to the song's lyrics (the line at the same time, same words), or dismisses it. */
export async function decideLyricFix(auth: AuthContext, workspaceId: string, projectId: string, captureId: string, fixId: string, action: 'apply' | 'dismiss') {
  await access(auth, workspaceId, true);
  const { mv } = await load(workspaceId, projectId);
  const row = await byId(captureId);
  if (row.projectId !== projectId) throw AppError.notFound('Performance capture');
  const fix = (row.lyricFixes ?? []).find((item) => item.id === fixId);
  if (!fix) throw AppError.notFound('Lyric fix');
  if (fix.status !== 'NEW') throw AppError.conflict(fix.status === 'APPLIED' ? 'This fix is already in the lyrics.' : 'This fix was dismissed.');
  if (action === 'apply' && fix.source !== undefined && fix.source !== null) {
    // A phrase of a lyrics line: only those words change in it (the rest of the line, and its breaks, stay).
    const lines = mv.lyrics?.lines ?? [];
    const target = lines[fix.source];
    const next = target ? (replacePhrase(target.text, fix.before, fix.after) ?? (replacePhrase(target.text, fix.after, fix.after) === null ? null : target.text)) : null;
    if (!target || next === null) throw AppError.conflict(`The lyrics no longer have “${fix.before}” on that line (they changed since the link went out). Edit it in Song & vision if “${fix.after}” is still right.`);
    if (next !== target.text) await updateLyrics(auth, workspaceId, projectId, lines.map((line, index) => ({ start: line.start, end: line.end, text: index === fix.source ? next : line.text })));
  } else if (action === 'apply') {
    const lines = mv.lyrics?.lines ?? [];
    const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
    // The same line: closest start, and still the words the singer saw (else the lyrics changed meanwhile).
    const at = lines.reduce((best, line, index) => (Math.abs(line.start - fix.start) < Math.abs((lines[best]?.start ?? Infinity) - fix.start) ? index : best), 0);
    const target = lines[at];
    if (!target || Math.abs(target.start - fix.start) > 0.5) throw AppError.conflict('That line is no longer in the lyrics (they changed since the link went out). Edit it in Song & vision.');
    if (norm(target.text) !== norm(fix.before) && norm(target.text) !== norm(fix.after)) {
      throw AppError.conflict(`The lyrics for that line now read “${target.text}”. Edit it in Song & vision if “${fix.after}” is still right.`);
    }
    await updateLyrics(auth, workspaceId, projectId, lines.map((line, index) => (index === at ? { start: line.start, end: line.end, text: fix.after } : { start: line.start, end: line.end, text: line.text })));
  }
  const status = action === 'apply' ? 'APPLIED' : 'DISMISSED';
  await sql`UPDATE mv_captures SET lyric_fixes = ${json((row.lyricFixes ?? []).map((item) => (item.id === fixId ? { ...item, status } : item)))}, updated_at = now() WHERE id = ${captureId}`;
  return listCaptures(auth, workspaceId, projectId);
}

export async function captureConsent(token: string, name: string, ip: string | null, heightCm?: number) {
  const row = await openRow(token);
  const body = row.kind === 'VIBE' && heightCm ? { ...(row.body ?? {}), heightCm } : row.body;
  await sql`UPDATE mv_captures SET consent_at = now(), consent_name = ${name}, consent_ip = ${ip}, body = ${body ? json(body) : null}, updated_at = now() WHERE id = ${row.id}`;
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
  // Always through this API (a guest's phone never depends on the bucket's CORS rule), and in
  // small parts past one: a long upload on mobile data is never one request a proxy can cut.
  if (input.size > TAKE_CHUNK) return { key, multipart: await startRelayMultipart(key, type, input.size, TAKE_CHUNK) };
  return { key, uploadUrl: await presignPut(key, type, TAKE_MAX, { relay: true }) };
}

/** A part's recording arrived: it is checked now (the page follows its status). */
export async function captureDone(token: string, partIndex: number, input: z.infer<typeof doneSchema>) {
  const row = await openRow(token, true);
  if (!row.askParts.includes(partIndex)) throw AppError.badRequest('This link does not ask for that part.');
  if (!input.key.startsWith(`${folder(row)}part-${partIndex}/`)) throw AppError.badRequest('That recording does not belong to this part. Record it again.');
  if (input.uploadId && input.parts?.length && !(await headObject(input.key))) {
    // Joined from storage's own list of the parts it holds (a proxy can alter the receipts the phone kept).
    const expected = Math.max(...input.parts.map((part) => part.partNumber));
    const joined = await completeFromStorage(input.key, input.uploadId, expected).catch((error: unknown) => {
      logger.warn({ err: error, captureId: row.id, key: input.key, expected }, 'capture multipart not completed');
      return null;
    });
    if (!joined) throw AppError.badRequest('The recording did not arrive whole. Send it again.');
    if (joined.missing.length) {
      logger.warn({ captureId: row.id, key: input.key, missing: joined.missing }, 'capture multipart missing parts');
      throw AppError.badRequest(`Piece${joined.missing.length === 1 ? '' : 's'} ${joined.missing.join(', ')} of the recording did not arrive. Send it again.`);
    }
  }
  if (!(await headObject(input.key))) throw AppError.badRequest('The recording has not finished uploading.');
  const previous = row.takes[String(partIndex)];
  // The face read while they sang sits beside the recording.
  let mouthKey: string | undefined;
  if (input.mouth && input.mouth.t.length >= 20) {
    mouthKey = input.key.replace(/\.[a-z0-9]+$/i, '.mouth.json');
    await uploadBuffer(mouthKey, Buffer.from(JSON.stringify(input.mouth)), 'application/json').catch((error: unknown) => {
      logger.warn({ err: error, captureId: row.id }, 'mouth track not saved');
      mouthKey = undefined;
    });
  }
  // The body read while they moved (vibe), likewise.
  let poseKey: string | undefined;
  if (row.kind === 'VIBE' && input.pose && input.pose.t.length >= 20) {
    poseKey = input.key.replace(/\.[a-z0-9]+$/i, '.pose.json');
    await uploadBuffer(poseKey, Buffer.from(JSON.stringify(input.pose)), 'application/json').catch((error: unknown) => {
      logger.warn({ err: error, captureId: row.id }, 'pose track not saved');
      poseKey = undefined;
    });
  }
  await setTake(row.id, partIndex, {
    status: 'CHECKING',
    key: input.key,
    contentType: input.contentType,
    offsetMs: input.offsetMs,
    at: new Date().toISOString(),
    attempts: (previous?.attempts ?? 0) + 1,
    ...(mouthKey ? { mouthKey } : {}),
    ...(poseKey ? { poseKey } : {}),
  });
  background(`${row.id}:${partIndex}`, () => evaluateTake(row.id, partIndex));
  return publicCapture(token);
}

/**
 * The singer deletes a part's recording (`partIndex`), or every recording on the link (null), to record
 * it fresh: the files leave storage (the part's whole folder: the video, the face / body tracks and the
 * frames read from it; what an approved capture gave the character lives in the character's own folder,
 * untouched), the part asks for a new take, and the upload it used is given back.
 */
export async function captureDeleteTakes(token: string, partIndex: number | null) {
  const row = await openRow(token);
  if (partIndex !== null && !row.askParts.includes(partIndex)) throw AppError.badRequest('This link does not ask for that part.');
  const parts = (partIndex === null ? row.askParts : [partIndex]).filter((index) => row.takes[String(index)]);
  if (!parts.length) return publicCapture(token);
  if (parts.some((index) => running.has(`${row.id}:${index}`) || row.takes[String(index)]?.status === 'CHECKING')) {
    throw AppError.badRequest('A recording is still being checked: delete it in a moment.');
  }
  for (const index of parts) {
    await deletePrefix(`${folder(row)}part-${index}/`).catch((error: unknown) => logger.warn({ err: error, captureId: row.id, part: index }, 'capture recording files not all deleted'));
  }
  await sql`
    UPDATE mv_captures SET takes = takes - ${parts.map(String)}::text[], upload_grants = GREATEST(0, upload_grants - ${parts.length}), updated_at = now()
    WHERE id = ${row.id}`;
  logger.info({ captureId: row.id, parts }, 'capture recordings deleted by the singer');
  return publicCapture(token);
}

/** Every part passed: the director reviews the whole session. */
export async function captureFinish(token: string) {
  const row = await openRow(token, true);
  const waiting = row.askParts.filter((index) => row.takes[String(index)]?.status !== 'OK');
  if (waiting.length) throw AppError.badRequest(`Part ${waiting.map((index) => index + 1).join(', ')} still need${waiting.length === 1 ? 's' : ''} a recording.`);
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

/** A track the page read in the browser (null when missing, unreadable or too short). */
async function jsonTrack<T extends { t: number[] }>(key: string, dir: string, name: string): Promise<T | null> {
  try {
    const file = join(dir, name);
    await downloadToFile(key, file);
    const track = JSON.parse(await readFile(file, 'utf8')) as T;
    return Array.isArray(track.t) && track.t.length >= 20 ? track : null;
  } catch (error) {
    logger.warn({ err: error, key }, 'browser track not read');
    return null;
  }
}

/** The face read in the browser for a take (null when it is missing or unreadable). */
async function mouthTrack(key: string, dir: string): Promise<MouthTrack | null> {
  try {
    const file = join(dir, 'mouth.json');
    await downloadToFile(key, file);
    const track = JSON.parse(await readFile(file, 'utf8')) as MouthTrack;
    return Array.isArray(track.t) && track.t.length >= 20 ? track : null;
  } catch (error) {
    logger.warn({ err: error, key }, 'mouth track not read');
    return null;
  }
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
    // Nothing at all recorded after the count-in: nothing to keep (the page carries on to the next part).
    if (!durationSec || durationSec < offset + 1) {
      await done({ status: 'OK', usable: part.lines.map(() => false), coach: 'This recording stopped before the singing started. Carry on: anything still missing is asked for at the end, only if no other part has it.' });
      return;
    }
    // A shorter take is kept for what it has (VIBE: its moves so far).
    const short = durationSec < length * 0.8 + offset;
    if (row.kind === 'VIBE') {
      const track = take.poseKey ? await jsonTrack<PoseTrack>(take.poseKey, dir, 'pose.json') : null;
      const result = await checkVibeTake({
        video,
        dir,
        durationSec,
        part,
        offset,
        track,
        attempts: take.attempts,
        saveFrame: async (file, index) => {
          const key = `${folder(row)}part-${partIndex}/frames/${randomUUID().slice(0, 8)}-${index}.jpg`;
          await uploadFile(key, file, 'image/jpeg');
          return key;
        },
      });
      // Kept either way: a part that cannot guide the moves is asked for once, at the end of the session.
      await done({
        status: 'OK',
        usable: [result.ok],
        coach: result.ok ? result.coach : `Kept for now. ${result.coach} If it cannot be used, ${env.BOT_NAME} asks for this part once, at the end.`,
        frames: result.frames, best: [0, 2], vibe: { ...result.vibe, ...(take.poseKey ? { poseKey: take.poseKey } : {}) } });
      return;
    }
    // In time: the voice against when each word is heard (song time = part.from + t - offset).
    const levels = await levelsOf(video, dir).catch(() => [] as number[]);
    const expected = expectedVoicing(part, part.from - offset, durationSec, RATE);
    const sync = levels.length ? voicingMatch(levels, expected, RATE) : { lag: 0, agreement: 0, coverage: 0, bleed: false };

    // The mouth, read in the browser while they sang: the lips' own timing (no microphone needed),
    // how wide each line and word opened, and the clearest moment of each line for its still.
    const track = take.mouthKey ? await mouthTrack(take.mouthKey, dir) : null;
    const lips = track ? mouthMatch(track, expected, RATE) : null;
    const readable = Boolean(lips && lips.seen >= 0.5);
    const lag = readable ? lips!.lag : sync.lag;
    // Line by line: the lips when they were readable (no mic bleed can fool them), else the voice.
    const activity = track && readable ? mouthActivity(track, RATE, expected.length / RATE).map((value) => (Number.isNaN(value) ? Number.NaN : value >= 0.35 ? 1 : 0)) : null;
    const signal = activity ?? (levels.length && !sync.bleed ? voicedFrames(levels.slice(0, expected.length)) : null);
    const timing = signal ? lineTimings(signal, part.lines, part.from - offset, RATE) : null;
    // A line's own lag where it was clearly sung, else the take's.
    const lineLag = (index: number): number => {
      const own = timing?.[index];
      return own && own.coverage >= 0.4 ? own.lag : lag;
    };
    const mouths = track && readable ? lineMouths(track, part.lines, { from: part.from, offset, lag }, part.lines.map((_, index) => lineLag(index))) : null;
    // The head, eyes and brows on each line, and how the singer moves over the take (the video's singing shots copy them).
    const faces = track && readable ? lineFaces(track, part.lines, { from: part.from, offset, lag }, part.lines.map((_, index) => lineLag(index))) : null;
    const motion = track && faces ? motionProfile(track, faces) : null;
    // Lines sung clearly but off the beat by themselves (the take's overall lag is coached on its own).
    const offBeat = (timing ?? [])
      .map((item, index) => ({ ...item, line: part.lines[index]! }))
      .filter((item) => item.coverage >= 0.4 && Math.abs(item.lag) >= 0.3 && Math.abs(item.lag - lag) >= 0.2 && item.line.text.split(/\s+/).length >= 2)
      .sort((a, b) => Math.abs(b.lag) - Math.abs(a.lag));
    const quote = (text: string): string => `“${text.slice(0, 40)}${text.length > 40 ? '…' : ''}”`;

    // Lines the recording reaches (it may have stopped early: those after it are simply not in this take).
    const recorded = part.lines.map((line, index) => line.end - part.from + offset + lineLag(index) <= durationSec + 0.25);
    // On camera: one frame per recorded line, at its clearest mouth shape (else mid-line), moved by the measured lag.
    const reached = recorded.indexOf(false);
    const lines = part.lines.slice(0, Math.min(FRAMES_MAX, reached < 0 ? part.lines.length : reached));
    if (!lines.length) {
      await done({ status: 'OK', usable: part.lines.map(() => false), sync, coach: 'The recording stopped before the first line ended. Carry on: anything still missing is asked for at the end, only if no other part has it.' });
      return;
    }
    const frames: string[] = [];
    for (const [index, line] of lines.entries()) {
      const peak = mouths?.[index]?.peakAt;
      const mid = (line.start + line.end) / 2 - part.from + offset + lineLag(index);
      const at = Math.min(durationSec - 0.05, Math.max(0, peak !== null && peak !== undefined && (mouths?.[index]?.seen ?? 0) >= 0.5 ? peak : mid));
      const file = join(dir, `line-${index}.jpg`);
      await ffmpeg(['-ss', at.toFixed(2), '-i', video, '-frames:v', '1', '-vf', "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', file]);
      const key = `${folder(row)}part-${partIndex}/frames/${randomUUID().slice(0, 8)}-${index}.jpg`;
      await uploadFile(key, file, 'image/jpeg');
      frames.push(key);
    }
    const blocks = await Promise.all(frames.map((key) => photoBlock(key)));
    const measured = (index: number): string => {
      const mouth = mouths?.[index];
      const face = faces?.[index];
      const parts = [
        mouth ? `jaw opened to ${Math.round(mouth.open * 100)}%, ${Math.round(mouth.relative * 100)}% of their widest${mouth.note ? `; ${mouth.note}` : ''}` : '',
        face ? `head nod ${face.nod}°, turn ${face.turn}°, tilt ${face.tilt}°, eyes closed ${Math.round(face.eyesClosed * 100)}%; ${face.note}` : '',
      ].filter(Boolean);
      return parts.length ? ` (face tracking: ${parts.join('; ')})` : '';
    };
    const { data: look } = await parse(
      'music-video',
      LookSchema,
      `You are ${env.BOT_NAME}, checking a singer's self-recorded performance capture for a music video. The frames guide how their face and lips move in the video's singing shots, ` +
        'so judge only what matters for that: one face, front-on, lit enough to read, mouth clear and visibly forming the words, real emotion. Never comment on looks. Be kind and specific.' +
        (mouths ? ' Each frame was taken at the moment the mouth was most open on its line; the face-tracking measurements given with it are reliable for how far the jaw opened.' : ''),
      [
        { type: 'text', text: `Part ${partIndex + 1}. Each frame is taken ${mouths ? 'at the clearest mouth shape' : 'in the middle'} of a sung line:` },
        ...lines.flatMap((line, index) => [{ type: 'text' as const, text: `Frame ${index}: “${line.text}”${measured(index)}` }, blocks[index]!]),
      ],
      { effort: 'low' },
    );
    // Mumbled: a line of words where the jaw barely moved. Its still and note would teach the singing
    // shots a closed mouth on those words, so any one is sung again (the line is named).
    const mumbled = (mouths ?? []).flatMap((mouth, index) => (mouth.mumbled ? [part.lines[index]!] : []));
    const lipsClear = mumbled.length === 0;
    const visual = look.face && look.mouth && look.light && look.onePerson && (look.singing || Boolean(mouths && lipsClear)) && lipsClear;
    const voiceInTime = sync.agreement >= 0.66 && sync.coverage >= 0.55 && !sync.bleed;
    // The lips are what the shots follow: lips in time pass the part even when the mic is unclear
    // (or the song leaked into it); with no face reading, the voice decides.
    const lipsInTime = readable && lips!.agreement >= 0.62 && lips!.coverage >= 0.6;
    const inTime = readable ? lipsInTime || voiceInTime : voiceInTime;
    const reasons: string[] = [];
    if (!inTime) {
      if (sync.bleed && !readable) reasons.push('The song is coming through the microphone: please wear headphones so only your voice is recorded.');
      else if (readable && lips!.coverage < 0.6) reasons.push('Your lips were not moving on several lines: sing every word out, mouth open, as if to the back of the room.');
      else if (sync.coverage < 0.55 && !readable) reasons.push('Your voice was hard to hear on several lines: sing out every word, close to the phone.');
      else if (offBeat.length)
        reasons.push(
          `${offBeat
            .slice(0, 2)
            .map((item) => `${quote(item.line.text)} came in ${Math.abs(item.lag).toFixed(1)} s ${item.lag > 0 ? 'late' : 'early'}`)
            .join(' and ')}: start each word as it lights up.`,
        );
      else reasons.push('Some lines were out of time with the song: follow the highlighted words and sing right on them.');
    }
    if (Math.abs(lag) > 0.45) reasons.push(`You came in about ${Math.abs(lag).toFixed(1)} s ${lag > 0 ? 'late' : 'early'}: start each line on the highlight.`);
    if (!lipsClear) reasons.push(`Your lips barely moved on ${mumbled.slice(0, 2).map((line) => `“${line.text.slice(0, 40)}”`).join(' and ')}: open your mouth on every word so it reads on camera.`);
    if (!visual && lipsClear && look.coach.trim()) reasons.push(look.coach.trim());
    else if (!visual && lipsClear) reasons.push('Keep your whole face in the oval, facing the camera, lit from the front, with nothing over your mouth.');
    if (readable && lips!.seen < 0.8 && reasons.length < 2) reasons.push('Your face left the frame for part of it: keep it inside the oval the whole time.');
    // Never a loop without end: from the third try, a take with a clear face and a sung, mostly-in-time
    // part is kept (the director works with it), with the note on what was off.
    const usable = look.face && look.mouth && look.onePerson && (readable ? lips!.coverage >= 0.45 && lips!.agreement >= 0.45 : sync.coverage >= 0.4 && sync.agreement >= 0.45);
    const accepted = !(inTime && visual) && take.attempts >= 3 && usable;
    const ok = (inTime && visual) || accepted;
    // Passed, with room to grow: the quietest line by name.
    const small = mouths?.map((mouth, index) => ({ mouth, line: part.lines[index]! })).filter((item) => !item.mouth.mumbled && item.mouth.relative < 0.35 && item.line.text.split(/\s+/).length >= 3);
    const still = motion && motion.headRange < 4 && motion.nodsPerMin < 4;
    const polish = accepted
      ? `Kept after ${take.attempts} tries: ${reasons[0] ?? 'it is close enough'} ${env.BOT_NAME} will work with it.`
      : !look.expressive
      ? 'Usable. Next time let the feeling show more in your eyes and brows.'
      : still
        ? 'Usable. Let your head move with the song next time (a nod on the beat, a tilt on the long notes): the video copies how you move.'
      : small?.length
        ? `Usable. Open a little wider on “${small[0]!.line.text.slice(0, 40)}” next time.`
        : offBeat.length
          ? `Usable. ${quote(offBeat[0]!.line.text)} was a touch ${offBeat[0]!.lag > 0 ? 'late' : 'early'}: land it on the highlight next time.`
          : '';
    // Never sent back here: what this take has is kept, line by line. A line is usable when it was
    // recorded, the take reads (face, mouth, in time) and the lips moved on it; the rest can come from
    // another part with the same words, and what no part has is asked for once, at the end.
    const takeGood = ok || usable;
    const mumbledAt = new Set((mouths ?? []).flatMap((mouth, index) => (mouth.mumbled ? [index] : [])));
    const upTo = reached < 0 ? part.lines.length : reached;
    // Face only: a line is usable whenever the face reads (one person, in frame); lips and timing never count.
    const faceReads = look.face && look.onePerson;
    const usableLines = part.lines.map((_, index) => index < upTo && (faceOnly(row) ? faceReads : takeGood && !mumbledAt.has(index)));
    const kept = usableLines.filter(Boolean).length;
    const gapNote =
      kept === part.lines.length
        ? ''
        : kept === 0
          ? `Kept, but nothing in it can guide the shots yet${reasons[0] ? `: ${reasons[0]}` : '.'} Carry on: if no other part has these lines, ${env.BOT_NAME} asks for them once, at the end.`
          : `Kept: ${kept} of ${part.lines.length} lines are usable${short ? ' (it stopped early)' : ''}. Carry on: lines your other parts have are taken from them, and only what is still missing is asked for at the end.`;
    await done({
      status: 'OK',
      usable: usableLines,
      sync,
      look: { face: look.face, frontal: look.frontal, light: look.light, mouth: look.mouth, onePerson: look.onePerson, singing: look.singing, expressive: look.expressive },
      frames,
      lineNotes: look.lineNotes.slice(0, frames.length).map((note) => note.slice(0, 200)),
      best: look.best.filter((index) => index >= 0 && index < frames.length).slice(0, 3),
      coach: faceOnly(row)
        ? faceReads
          ? look.expressive
            ? 'Your face and feeling read clearly.'
            : 'Usable. Let more feeling show in your eyes and brows, and move your head with the song.'
          : 'Keep your whole face in the oval, facing the camera and lit from the front, so it can be read.'
        : gapNote || (ok ? polish : reasons.slice(0, 2).join(' ')),
      ...(lips && mouths ? { mouth: { sync: lips, lines: mouths.map(({ words: _words, ...line }) => line) } } : {}),
      ...(timing ? { timing } : {}),
      ...(faces ? { face: { lines: faces, motion } } : {}),
    });
  } catch (error) {
    logger.warn({ err: error, captureId, partIndex }, 'capture take check failed');
    await setTake(captureId, partIndex, { ...take, status: 'REDO', coach: 'We could not read that recording. Please record the part again.', checkedAt: new Date().toISOString() });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The review's verdict, applied: retakes go back on the SAME link (the person is usually still on the
 * page, which shows them at once) and are emailed; after AUTO_ROUNDS reviews the session is approved
 * as it is (every part passed its own check): never a loop they can't get out of.
 */
async function settleReview(row: CaptureRow, data: { verdict: 'APPROVE' | 'RETAKES'; summary: string; retakes: Review['retakes']; profile: string }): Promise<{ review: Review; merged: Record<string, unknown>; reopened: boolean }> {
  // The creator approved it themselves: the director's notes are kept, but nothing is asked again.
  const retakes = data.verdict === 'RETAKES' && row.rounds < AUTO_ROUNDS && row.ownerVerdict !== 'APPROVED' ? data.retakes.filter((item) => row.parts.some((part) => part.index === item.part)) : [];
  const review: Review = { verdict: retakes.length ? 'RETAKES' : 'APPROVE', summary: data.summary, retakes, profile: data.profile, at: new Date().toISOString() };
  const merged = { ...((row.review as unknown as Record<string, unknown>) ?? {}), ...review };
  if (!retakes.length) return { review, merged, reopened: false };
  for (const item of retakes) {
    const take = row.takes[String(item.part)];
    if (take) await setTake(row.id, item.part, { ...take, status: 'REDO', coach: `${item.reason} ${item.howTo}`.trim() });
  }
  const [reopened] = await sql<{ token: string | null }[]>`
    UPDATE mv_captures SET status = 'OPEN', rounds = rounds + 1, review = ${json(merged)},
      expires_at = GREATEST(COALESCE(expires_at, now()), now() + interval '45 minutes'), upload_grants = LEAST(upload_grants, ${UPLOAD_GRANTS - 20}), updated_at = now()
    WHERE id = ${row.id} AND status = 'REVIEWING' RETURNING token`;
  // In case they left the page: the same link, by email, with what to do again.
  const token = reopened?.token ?? (await relink(row, row.askParts, row.rounds + 1));
  await singerInvite(await byId(row.id), token, retakes.map((item) => ({ part: item.part, reason: item.reason }))).catch((error: unknown) =>
    logger.warn({ err: error, captureId: row.id }, 'retake email not sent'),
  );
  return { review, merged, reopened: true };
}

/** A vibe session reviewed: retakes on the same link, or the character gets how they move and their body. */
async function reviewVibeCapture(row: CaptureRow): Promise<void> {
  const heightCm = row.body?.heightCm ?? null;
  const result = await reviewVibe({ parts: row.parts, takes: row.takes, heightCm });
  const { merged, reopened } = await settleReview(row, { verdict: result.data.verdict, summary: result.data.summary, retakes: result.data.retakes, profile: result.data.moves });
  if (reopened) return;
  await applyVibe({ captureId: row.id, workspaceFolder: keys.studio(row.workspaceId, row.projectId), characterId: row.characterId, songKey: row.songKey, parts: row.parts, takes: row.takes, review: result, heightCm });
  await sql`UPDATE mv_captures SET status = 'APPROVED', approved_at = now(), token = NULL, previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END,
    review = ${json(merged)}, updated_at = now() WHERE id = ${row.id}`;
  logger.info({ captureId: row.id }, 'vibe capture approved');
  await honourOwner(row.id);
  await approvedMail(row, result.data.summary);
}

/** To whoever started it: the capture is approved and in use. */
async function approvedMail(row: CaptureRow, summary: string): Promise<void> {
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { email: true } });
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${row.projectId}`;
  const [named] = await sql<{ name: string }[]>`SELECT name FROM mv_characters WHERE id = ${row.characterId}`;
  if (!owner?.email) return;
  await sendMail(
    owner.email,
    captureDoneMail({
      singer: row.singerName,
      character: named?.name ?? row.singerName,
      project: project?.title ?? 'your music video',
      summary,
      kind: row.kind,
      url: `${env.WEB_APP_URL}/dashboard/music-video/${row.projectId}#performance-capture`,
    }),
  ).catch((error: unknown) => logger.warn({ err: error, captureId: row.id }, 'capture done email not sent'));
}

/** The director's review of the whole session: approve it, or ask for some parts again (same link). */
/** Lyrics compared by their words only (case, punctuation and spacing aside). */
const sameWords = (text: string): string =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** A take's line can guide the shots (older takes, before per-line keeping: a passed take with its frame). */
const lineKept = (take: TakeState | undefined, index: number): boolean => Boolean(take && (take.usable ? take.usable[take.usable.length === 1 && index > 0 ? 0 : index] : take.status === 'OK' && take.frames?.[index]));

/** The words of every line some part (other than `except`) has usable. */
function coveredLines(row: CaptureRow, except?: number): Set<string> {
  const have = new Set<string>();
  for (const part of row.parts) {
    if (part.index === except) continue;
    const take = row.takes[String(part.index)];
    part.lines.forEach((line, index) => {
      if (lineKept(take, index)) have.add(sameWords(line.text));
    });
  }
  return have;
}

/**
 * What the whole session still lacks, once every part is in. Lip sync: lines that no part has usable
 * (a chorus sung clearly once covers every chorus). Vibe: parts that could not guide the moves.
 */
function sessionGaps(row: CaptureRow): Review['retakes'] {
  const quote = (text: string): string => `“${text.slice(0, 48)}${text.length > 48 ? '…' : ''}”`;
  if (row.kind === 'VIBE') {
    return row.parts.flatMap((part) => {
      const take = row.takes[String(part.index)];
      return take && !lineKept(take, 0) ? [{ part: part.index, reason: 'This part could not guide the moves.', howTo: take.coach ?? 'Whole body in frame, moving with the song.' }] : [];
    });
  }
  // Face only: a part is asked again only when nothing in it shows the face.
  if (faceOnly(row)) {
    return row.parts.flatMap((part) => {
      const take = row.takes[String(part.index)];
      return take && !take.usable?.some(Boolean) ? [{ part: part.index, reason: 'Your face could not be read in this part.', howTo: 'Whole face in the oval, facing the camera, lit from the front.' }] : [];
    });
  }
  const have = coveredLines(row);
  return row.parts.flatMap((part) => {
    const missing = part.lines.filter((line) => sameWords(line.text) && !have.has(sameWords(line.text)));
    if (!missing.length) return [];
    const take = row.takes[String(part.index)];
    return [
      {
        part: part.index,
        reason: `Still needed (no part has ${missing.length === 1 ? 'it' : 'them'} clearly yet): ${missing.slice(0, 3).map((line) => quote(line.text)).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}.`,
        howTo: take?.coach && !take.coach.startsWith('Kept') ? take.coach : 'Face in the oval, mouth open on every word, right on the highlight.',
      },
    ];
  });
}

async function reviewCapture(captureId: string): Promise<void> {
  const row = await byId(captureId);
  if (row.status !== 'REVIEWING') return;
  // The whole session is in: only what no part has is asked for (once per round, never on the spot).
  const gaps = sessionGaps(row);
  if (gaps.length && row.ownerVerdict !== 'APPROVED') {
    const summary = `${gaps.length === 1 ? 'One part has' : `${gaps.length} parts have`} something no other part covers. Everything else is kept.`;
    const { reopened } = await settleReview(row, { verdict: 'RETAKES', summary, retakes: gaps, profile: row.review?.profile ?? '' });
    if (reopened) return;
  }
  if (row.kind === 'VIBE') return reviewVibeCapture(await byId(captureId));
  const shown: { key: string; part: number; line: number }[] = [];
  const summary: string[] = [];
  for (const part of row.parts) {
    const take = row.takes[String(part.index)];
    if (!take?.frames?.length) continue;
    const picks = (take.best?.length ? take.best : [0]).slice(0, 2);
    for (const line of picks) if (take.frames[line]) shown.push({ key: take.frames[line]!, part: part.index, line });
    summary.push(
      `Part ${part.index} (${part.lines.length} lines): in time ${Math.round((take.sync?.agreement ?? 0) * 100)}%, voice heard ${Math.round((take.sync?.coverage ?? 0) * 100)}%, ${take.sync?.lag && Math.abs(take.sync.lag) > 0.2 ? `${take.sync.lag.toFixed(2)} s ${take.sync.lag > 0 ? 'late' : 'early'}` : 'on time'}; ` +
        `face ${take.look?.frontal ? 'front-on' : 'turned'}, ${take.look?.expressive ? 'expressive' : 'reserved'}. ` +
        (take.mouth
          ? `Face tracking: lips in time ${Math.round(take.mouth.sync.agreement * 100)}%, mouth moving on ${Math.round(take.mouth.sync.coverage * 100)}% of the words, opens to ${Math.round(take.mouth.sync.articulation * 100)}% on big notes; per line: ${take.mouth.lines.map((line) => `${Math.round(line.relative * 100)}%${line.mumbled ? ' (mumbled)' : ''}${line.note ? ` ${line.note}` : ''}`).join(' | ')}. `
          : '') +
        (take.face?.motion ? `Head and face, measured: ${take.face.motion.note} Per line: ${take.face.lines.map((line) => line.note).join(' | ')}. ` : '') +
        `Line notes: ${(take.lineNotes ?? []).join(' | ')}`,
    );
  }
  const images = shown.slice(0, 18);
  const blocks = await Promise.all(images.map((item) => photoBlock(item.key)));
  const { data } = await parse(
    'music-video',
    ReviewSchema,
    faceOnly(row)
      ? `You are ${env.BOT_NAME}, the music-video director, approving a face-and-feeling capture of someone who does not sing on screen. It guides how their face, expressions, head and neck move in every shot (their look comes from casting photos). ` +
          'Judge only the face: readable, expressive, real feeling, natural head and neck movement. Never ask again over lip sync, timing or words. Describe in the profile how their face moves and shows feeling.'
      : `You are ${env.BOT_NAME}, the music-video director, approving a singer's performance capture. It will guide the lip-synced singing shots (expression and lip movement only; their look comes from casting photos). ` +
        'Approve unless a part would mislead those shots (unreadable mouth, flat or wrong delivery, out of time). Ask again only for parts that truly need it, with a clear reason and how to sing it.',
    [
      { type: 'text', text: summary.join('\n') },
      ...images.flatMap((item, index) => [{ type: 'text' as const, text: `Frame ${index}: part ${item.part}, line ${item.line + 1}` }, blocks[index]!]),
    ],
  );
  // A part is asked again only when something in it is not covered by the other parts (face only: never
  // over words; a part with no readable face was already asked for by sessionGaps).
  const needed = faceOnly(row) ? [] : data.retakes.filter((item) => {
    const part = row.parts.find((candidate) => candidate.index === item.part);
    if (!part) return false;
    const elsewhere = coveredLines(row, part.index);
    return part.lines.some((line) => sameWords(line.text) && !elsewhere.has(sameWords(line.text)));
  });
  const { merged, reopened } = await settleReview(row, { ...data, verdict: needed.length ? data.verdict : 'APPROVE', retakes: needed });
  if (reopened) return;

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
      const mouth = take.mouth?.lines[index];
      const face = take.face?.lines[index];
      // Only lines kept as usable (another part with the same words gives the rest).
      if (take.frames[index] && lineKept(take, index)) {
        lines.push({
          text: line.text,
          still: await copy(take.frames[index]!),
          note: take.lineNotes?.[index] ?? '',
          ...(mouth ? { mouth: { open: mouth.open, relative: mouth.relative, note: mouth.note } } : {}),
          ...(face ? { face: { emotion: face.emotion, note: face.note } } : {}),
        });
      }
    }
  }
  // Measured over the whole session: how wide they sing, and how far their lips lead their voice.
  const tracked = row.parts.flatMap((part) => {
    const take = row.takes[String(part.index)];
    return take?.mouth && take.mouth.sync.seen >= 0.5 ? [{ take, lips: take.mouth.sync }] : [];
  });
  const middle = (values: number[]): number | undefined => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined);
  const articulation = middle(tracked.map((item) => item.lips.articulation));
  const leads = tracked.filter((item) => (item.take.sync?.agreement ?? 0) >= 0.6 && !item.take.sync?.bleed).map((item) => Math.round(((item.take.sync?.lag ?? 0) - item.lips.lag) * 1000));
  const leadMs = middle(leads);
  const measuredLine =
    articulation !== undefined
      ? ` Measured from their face: the jaw opens to about ${Math.round(articulation * 100)}% on the big notes (${articulation >= 0.45 ? 'a wide, open singer' : articulation >= 0.25 ? 'a natural, medium opening' : 'a small, close-mouthed delivery'})${leadMs !== undefined && Math.abs(leadMs) >= 30 ? `, lips ${leadMs > 0 ? 'shaping each word about' : 'trailing the voice by about'} ${Math.abs(leadMs)} ms${leadMs > 0 ? ' before it is heard' : ''}` : ''}.`
      : '';
  // How they move over the whole session (the takes' own profiles, merged): nods, head range, lean, eyes, feelings.
  const profiles = row.parts.flatMap((part) => {
    const motion = row.takes[String(part.index)]?.face?.motion;
    return motion ? [motion] : [];
  });
  const faceLines = row.parts.flatMap((part) => row.takes[String(part.index)]?.face?.lines ?? []);
  const motion: MotionProfile | undefined = profiles.length
    ? (() => {
        const counts = new Map<string, number>();
        for (const face of faceLines) counts.set(face.emotion, (counts.get(face.emotion) ?? 0) + 1);
        const emotions = [...counts.entries()].map(([label, count]) => ({ label, share: Math.round((count / Math.max(1, faceLines.length)) * 100) / 100 })).sort((a, b) => b.share - a.share);
        const nodsPerMin = middle(profiles.map((item) => item.nodsPerMin)) ?? 0;
        const headRange = middle(profiles.map((item) => item.headRange)) ?? 0;
        const tilt = middle(profiles.map((item) => item.tilt)) ?? 0;
        const eyesClosed = middle(profiles.map((item) => item.eyesClosed)) ?? 0;
        const habits = [
          nodsPerMin >= 25 ? `nods with the beat a lot (about ${nodsPerMin} a minute)` : nodsPerMin >= 8 ? `nods with the beat (about ${nodsPerMin} a minute)` : 'keeps the head fairly still',
          headRange >= 15 ? 'big, free head and neck movement' : '',
          tilt >= 7 ? 'a habitual head tilt' : '',
          eyesClosed >= 0.25 ? `eyes closed on about ${Math.round(eyesClosed * 100)}% of the lines` : '',
        ].filter(Boolean);
        return { nodsPerMin, headRange, tilt, eyesClosed, emotions, note: `Mostly ${emotions.slice(0, 2).map((item) => item.label).join(', then ')}; ${habits.join(', ')}.` };
      })()
    : undefined;
  const movedLine = motion ? ` Head, neck and feeling, measured: ${motion.note}` : '';
  const stillKeys = data.stills.flatMap((index) => (images[index] ? [images[index]!.key] : [])).slice(0, 6);
  const stills = await Promise.all((stillKeys.length ? stillKeys : images.slice(0, 4).map((item) => item.key)).map(copy));
  const character = await sql<{ expressionKeys: string[] | null; capture: CharacterCapture | null }[]>`SELECT expression_keys, capture FROM mv_characters WHERE id = ${row.characterId}`;
  const earlier = character[0]?.capture ? new Set([...character[0].capture.lines.map((line) => line.still)]) : new Set<string>();
  // Real singing stills from the capture first; stills from uploaded videos keep the rest of the room.
  const expressionKeys = [...stills, ...(character[0]?.expressionKeys ?? []).filter((key) => !earlier.has(key) && !key.includes('/capture/'))].slice(0, 6);
  const capture: CharacterCapture = {
    captureId: row.id,
    at: new Date().toISOString(),
    lines,
    ...(articulation !== undefined ? { articulation } : {}),
    ...(leadMs !== undefined ? { leadMs } : {}),
    ...(motion ? { motion } : {}),
  };
  await sql`
    UPDATE mv_characters SET expression_keys = ${expressionKeys}::text[], performance = ${`From their performance capture: ${data.profile.trim()}${measuredLine}${movedLine}`.slice(0, 1500)},
      capture = ${json(capture)}, updated_at = now()
    WHERE id = ${row.characterId}`;
  await sql`UPDATE mv_captures SET status = 'APPROVED', approved_at = now(), token = NULL, previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END,
    review = ${json(merged)}, updated_at = now() WHERE id = ${row.id}`;
  logger.info({ captureId: row.id, lines: lines.length }, 'performance capture approved');
  await honourOwner(row.id);
  await approvedMail(row, data.summary);
}
