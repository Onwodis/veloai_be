/**
 * Signed release forms (optional): a cast member agrees that their likeness, voice and recordings may
 * be used in the music video, on a public link (no account).
 *
 * The creator sends it from the character card (by email, or copies the link). The terms are frozen
 * when it is sent (what they read is what they sign, fingerprinted). The page shows the form, lets them
 * download the PDF, and they sign: typed full name, a drawn signature and a tick that they agree. The
 * signed PDF (signature, name, date and time on the form, plus a signing record page with every step,
 * its time and address) is saved in the bucket with its own fingerprint, and both sides can download it.
 * Free.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { sendMail } from '../services/mail/mail.service.js';
import { releaseInviteMail, releaseSignedMail } from '../services/mail/templates.js';
import { deleteObject, getObjectStream, keys, readUrl, uploadBuffer } from '../services/storage.service.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { buildReleasePdf, type ReleaseClause, type ReleaseEvent, type ReleaseTerms } from './releasePdf.js';
import { access, load, loadCharacter } from './service.js';

/** Long enough to read it, ask questions and sign; a new link is one click. */
export const RELEASE_DAYS = 14;
const SIGNATURE_MAX = 400 * 1024;

type Status = 'SENT' | 'SIGNED' | 'CANCELED';

interface ReleaseRow {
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
  terms: ReleaseTerms;
  termsHash: string;
  events: ReleaseEvent[];
  signedName: string | null;
  signedAt: Date | null;
  signedIp: string | null;
  signedAgent: string | null;
  signedZone: string | null;
  signedLocal: string | null;
  signatureKey: string | null;
  signedKey: string | null;
  signedHash: string | null;
  createdAt: Date;
}

/* ------------------------------------------------------------------ schemas */

const optionalEmail = z.union([z.email().max(200), z.literal('')]).default('');

export const releaseStartSchema = z.strictObject({
  personName: z.string().trim().min(2).max(120),
  personEmail: optionalEmail,
  producer: z.string().trim().min(2).max(120),
  compensation: z.string().trim().max(300).default(''),
  extraTerms: z.string().trim().max(2000).default(''),
  message: z.string().trim().max(600).default(''),
});
export const releaseEmailSchema = z.strictObject({ email: z.email().max(200) });
export const releaseSignSchema = z.strictObject({
  name: z.string().trim().min(2).max(120),
  agree: z.literal(true),
  /** The drawn signature: a PNG data URL from the page's canvas. */
  signature: z.string().max(Math.ceil((SIGNATURE_MAX * 4) / 3) + 64).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
  zone: z.string().trim().max(80).optional(),
  local: z.string().trim().max(80).optional(),
});

/* ------------------------------------------------------------------ helpers */

const linkUrl = (token: string): string => `${env.WEB_APP_URL}/release/${token}`;
const folder = (row: Pick<ReleaseRow, 'workspaceId' | 'projectId' | 'id'>): string => `${keys.studio(row.workspaceId, row.projectId)}/releases/${row.id}/`;
const newToken = (): string => randomBytes(24).toString('base64url');
const isLive = (row: ReleaseRow): boolean => row.status === 'SENT' && Boolean(row.token) && Boolean(row.expiresAt && row.expiresAt.getTime() > Date.now());
const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const fileName = (row: ReleaseRow): string => `Release - ${row.personName} - ${row.terms.project}.pdf`.replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 120);

async function byId(id: string): Promise<ReleaseRow> {
  const [row] = await sql<ReleaseRow[]>`SELECT * FROM mv_releases WHERE id = ${id}`;
  if (!row) throw AppError.notFound('Release form');
  return row;
}

async function owned(projectId: string, id: string): Promise<ReleaseRow> {
  const row = await byId(id);
  if (row.projectId !== projectId) throw AppError.notFound('Release form');
  return row;
}

async function addEvent(id: string, event: ReleaseEvent): Promise<void> {
  await sql`UPDATE mv_releases SET events = events || ${json([event])}::jsonb, updated_at = now() WHERE id = ${id}`;
}

/** The release's wording: plain, fair, and specific to this video and this person. */
export function releaseClauses(input: { person: string; producer: string; project: string; artist: string; appName: string; compensation: string; extraTerms: string }): ReleaseClause[] {
  const video = `the music video “${input.project}”${input.artist ? ` by ${input.artist}` : ''} (“the Video”)`;
  const clauses: ReleaseClause[] = [
    {
      heading: 'Permission',
      body: `I, ${input.person}, give ${input.producer} (“the Producer”), and the people the Producer works with on it, permission to record, use and publish my name, face, likeness, voice, singing, movements and performance, including the photos and recordings I provide through ${input.appName}, in ${video}.`,
    },
    {
      heading: 'How the Video is made',
      body: 'I understand the Video is made with AI-assisted tools: my real photos and recordings are used as references so that footage of me singing and performing can be created and edited for the Video. That footage will show me only in the Video and in the uses below, and never in a way that is sexual, degrading or puts words in my mouth that are not in the song.',
    },
    {
      heading: 'Where it may be used',
      body: 'The Video, its edits, short cuts, stills, trailers and behind-the-scenes material may be published on any platform or medium (streaming services, social media, television, live screens, and the artist’s and Producer’s own channels), worldwide, to share and promote the Video, the song and the artist.',
    },
    {
      heading: 'How long',
      body: 'This permission lasts for as long as the Video is published. It cannot be taken back for copies already published, but I may ask the Producer in writing not to use my likeness in new material made after my request.',
    },
    {
      heading: 'Payment',
      body: input.compensation ? `In return I receive: ${input.compensation}.` : 'I give this permission without payment, unless the Producer and I agree otherwise in writing.',
    },
    {
      heading: 'My photos and recordings',
      body: `My photos and recordings are stored securely by ${input.appName} for the Producer and used only to make the Video. Once the Video is finished I may ask the Producer to delete them; copies of the Video already made are not affected.`,
    },
  ];
  if (input.extraTerms) clauses.push({ heading: 'Further terms', body: input.extraTerms });
  clauses.push({
    heading: 'Signing',
    body: 'I am 18 or older (or my parent or guardian signs this with me), I have read this release and I sign it freely. My electronic signature, name and the date and time recorded with it have the same effect as signing on paper.',
  });
  return clauses;
}

async function invite(row: ReleaseRow, token: string, to: string): Promise<void> {
  await sendMail(
    to,
    releaseInviteMail({
      person: row.personName,
      from: row.terms.producer,
      project: row.terms.project,
      days: RELEASE_DAYS,
      message: row.message || undefined,
      url: linkUrl(token),
    }),
  );
  await addEvent(row.id, { event: 'EMAILED', at: new Date().toISOString(), to });
}

/* ------------------------------------------------------------------ the creator */

function ownerView(row: ReleaseRow) {
  const live = isLive(row);
  const at = (event: ReleaseEvent['event']): string | null => row.events.find((item) => item.event === event)?.at ?? null;
  return {
    id: row.id,
    characterId: row.characterId,
    personName: row.personName,
    personEmail: row.personEmail,
    producer: row.terms.producer,
    compensation: row.terms.clauses.find((clause) => clause.heading === 'Payment')?.body ?? '',
    status: row.status === 'SENT' && !live ? ('EXPIRED' as const) : row.status,
    url: live && row.token ? linkUrl(row.token) : null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    openedAt: at('OPENED'),
    downloadedAt: at('DOWNLOADED'),
    emailedAt: [...row.events].reverse().find((item) => item.event === 'EMAILED')?.at ?? null,
    signedAt: row.signedAt?.toISOString() ?? null,
    signedName: row.signedName,
    signedIp: row.signedIp,
    signedLocal: row.signedLocal,
    signedZone: row.signedZone,
    signedHash: row.signedHash,
    documentId: row.id.slice(0, 8).toUpperCase(),
  };
}
export type ReleaseView = ReturnType<typeof ownerView>;

/** Every release form still kept (waiting or signed), newest first: a signed one stays until deleted. */
export async function listReleases(auth: AuthContext, workspaceId: string, projectId: string): Promise<ReleaseView[]> {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const rows = await sql<ReleaseRow[]>`SELECT * FROM mv_releases WHERE project_id = ${projectId} AND status <> 'CANCELED' ORDER BY created_at DESC`;
  return rows.map(ownerView);
}

/** A new release form for the character (an unsigned one still out is closed). Free. */
export async function startRelease(auth: AuthContext, workspaceId: string, projectId: string, characterId: string, input: z.infer<typeof releaseStartSchema>) {
  await access(auth, workspaceId, true);
  const { project, mv } = await load(workspaceId, projectId);
  const character = await loadCharacter(projectId, characterId);
  const artist = ((mv as { artistName?: string | null }).artistName ?? '').trim();
  const terms: ReleaseTerms = {
    title: 'Appearance & Likeness Release',
    appName: env.APP_NAME,
    producer: input.producer,
    person: input.personName,
    role: character.name,
    project: project.title,
    artist,
    issuedAt: new Date().toISOString(),
    clauses: releaseClauses({ person: input.personName, producer: input.producer, project: project.title, artist, appName: env.APP_NAME, compensation: input.compensation, extraTerms: input.extraTerms }),
  };
  await sql`UPDATE mv_releases SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now()
    WHERE project_id = ${projectId} AND character_id = ${characterId} AND status = 'SENT'`;
  const token = newToken();
  const email = input.personEmail.toLowerCase();
  const [row] = await sql<ReleaseRow[]>`
    INSERT INTO mv_releases (project_id, workspace_id, character_id, created_by, person_name, person_email, message, token, expires_at, terms, terms_hash, events)
    VALUES (${projectId}, ${workspaceId}, ${characterId}, ${auth.userId}, ${input.personName}, ${email}, ${input.message}, ${token},
      now() + make_interval(days => ${RELEASE_DAYS}), ${json(terms)}, ${sha256(JSON.stringify(terms))}, ${json([{ event: 'SENT', at: terms.issuedAt }])})
    RETURNING *`;
  if (email) await invite(row!, token, email);
  logger.info({ projectId, characterId, emailed: Boolean(email) }, 'release form sent');
  return listReleases(auth, workspaceId, projectId);
}

/** Emails the link (a live link as it is; an expired one gets a fresh link first). Free. */
export async function emailRelease(auth: AuthContext, workspaceId: string, projectId: string, id: string, email: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (row.status !== 'SENT') throw AppError.badRequest(row.status === 'SIGNED' ? 'This release is already signed.' : 'This release form was closed. Send a new one.');
  const to = email.trim().toLowerCase();
  let token = row.token;
  if (!isLive(row) || !token) {
    token = newToken();
    await sql`UPDATE mv_releases SET previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = ${token},
      expires_at = now() + make_interval(days => ${RELEASE_DAYS}), updated_at = now() WHERE id = ${id}`;
  }
  await sql`UPDATE mv_releases SET person_email = ${to}, updated_at = now() WHERE id = ${id}`;
  await invite(await byId(id), token, to);
  return listReleases(auth, workspaceId, projectId);
}

/** A fresh link to copy (the old one stops working). Free. */
export async function renewRelease(auth: AuthContext, workspaceId: string, projectId: string, id: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (row.status !== 'SENT') throw AppError.badRequest('Only a release waiting to be signed gets a new link.');
  await sql`UPDATE mv_releases SET previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = ${newToken()},
    expires_at = now() + make_interval(days => ${RELEASE_DAYS}), updated_at = now() WHERE id = ${id}`;
  return listReleases(auth, workspaceId, projectId);
}

/** The signed PDF to download (a short-lived address). */
export async function releaseDownload(auth: AuthContext, workspaceId: string, projectId: string, id: string) {
  await access(auth, workspaceId, false);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  if (row.status !== 'SIGNED' || !row.signedKey) throw AppError.badRequest('It is not signed yet.');
  return { url: await readUrl(row.signedKey, fileName(row)) };
}

/** Closes an unsigned form, or deletes a signed one and its files (the creator's choice). */
export async function cancelRelease(auth: AuthContext, workspaceId: string, projectId: string, id: string) {
  await access(auth, workspaceId, true);
  await load(workspaceId, projectId);
  const row = await owned(projectId, id);
  await sql`UPDATE mv_releases SET status = 'CANCELED', previous_tokens = CASE WHEN token IS NULL THEN previous_tokens ELSE array_append(previous_tokens, token) END, token = NULL, updated_at = now() WHERE id = ${id}`;
  await Promise.all([row.signedKey, row.signatureKey].filter((key): key is string => Boolean(key)).map((key) => deleteObject(key))).catch((error: unknown) => logger.warn({ err: error, id }, 'release files not deleted'));
  logger.info({ id, signed: row.status === 'SIGNED' }, 'release form closed by the creator');
  return listReleases(auth, workspaceId, projectId);
}

/* ------------------------------------------------------------------ the performer (public) */

async function byToken(token: string): Promise<ReleaseRow> {
  const [row] = await sql<ReleaseRow[]>`SELECT * FROM mv_releases WHERE token = ${token}`;
  if (row) return row;
  const [old] = await sql<{ id: string }[]>`SELECT id FROM mv_releases WHERE ${token} = ANY(previous_tokens) LIMIT 1`;
  throw old ? AppError.badRequest('This link was replaced by a newer one: use the latest link you were sent.') : AppError.notFound('Release form');
}

/** A signed release stays open to download from its link; an unsigned one only until it runs out. */
async function readable(token: string): Promise<ReleaseRow> {
  const row = await byToken(token);
  if (row.status === 'CANCELED') throw AppError.badRequest('This release form was withdrawn.');
  if (row.status === 'SENT' && !isLive(row)) throw AppError.badRequest('This link has run out: ask for a new one.');
  return row;
}

export async function publicRelease(token: string, ip: string | null) {
  const row = await readable(token);
  if (row.status === 'SENT' && !row.events.some((item) => item.event === 'OPENED')) await addEvent(row.id, { event: 'OPENED', at: new Date().toISOString(), ip });
  return {
    status: row.status,
    documentId: row.id.slice(0, 8).toUpperCase(),
    terms: row.terms,
    termsHash: row.termsHash,
    message: row.message,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    signedAt: row.signedAt?.toISOString() ?? null,
    signedName: row.signedName,
  };
}
export type PublicRelease = Awaited<ReturnType<typeof publicRelease>>;

/** The PDF itself: unsigned to read before signing, or the signed copy once it is signed. */
export async function releasePdf(token: string, ip: string | null): Promise<{ body: Buffer | NodeJS.ReadableStream; name: string; size?: number | undefined }> {
  const row = await readable(token);
  if (row.status === 'SIGNED' && row.signedKey) {
    const object = await getObjectStream(row.signedKey);
    if (!object) throw AppError.notFound('Signed release');
    return { body: object.body, name: fileName(row), size: object.size };
  }
  await addEvent(row.id, { event: 'DOWNLOADED', at: new Date().toISOString(), ip });
  return { body: Buffer.from(await buildReleasePdf({ id: row.id, terms: row.terms, termsHash: row.termsHash })), name: fileName(row) };
}

export async function signRelease(token: string, input: z.infer<typeof releaseSignSchema>, meta: { ip: string | null; agent: string | null }) {
  const row = await readable(token);
  if (row.status === 'SIGNED') throw AppError.badRequest('This release is already signed.');
  const signature = Buffer.from(input.signature.slice(input.signature.indexOf(',') + 1), 'base64');
  const isPng = signature.length > 8 && signature.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isPng || signature.length > SIGNATURE_MAX || signature.length < 200) throw AppError.badRequest('Draw your signature in the box, then sign.');
  const at = new Date();
  const events: ReleaseEvent[] = [...row.events, { event: 'SIGNED', at: at.toISOString(), ip: meta.ip }];
  const pdf = await buildReleasePdf({
    id: row.id,
    terms: row.terms,
    termsHash: row.termsHash,
    signing: { name: input.name, signature, at, zone: input.zone ?? null, local: input.local ?? null, ip: meta.ip, agent: meta.agent, email: row.personEmail, events },
  });
  const base = folder(row);
  const signatureKey = `${base}signature.png`;
  const signedKey = `${base}signed-${at.getTime()}.pdf`;
  await uploadBuffer(signatureKey, signature, 'image/png');
  await uploadBuffer(signedKey, Buffer.from(pdf), 'application/pdf');
  // Signed once: a second request racing this one finds it signed and stops.
  const [updated] = await sql<ReleaseRow[]>`
    UPDATE mv_releases SET status = 'SIGNED', signed_name = ${input.name}, signed_at = ${at}, signed_ip = ${meta.ip}, signed_agent = ${meta.agent?.slice(0, 400) ?? null},
      signed_zone = ${input.zone ?? null}, signed_local = ${input.local ?? null}, signature_key = ${signatureKey}, signed_key = ${signedKey}, signed_hash = ${sha256(pdf)},
      events = ${json(events)}, updated_at = now()
    WHERE id = ${row.id} AND status = 'SENT'
    RETURNING *`;
  if (!updated) {
    await Promise.all([deleteObject(signatureKey), deleteObject(signedKey)]).catch(() => undefined);
    throw AppError.badRequest('This release is already signed.');
  }
  void signedMails(updated).catch((error: unknown) => logger.warn({ err: error, id: row.id }, 'release signed mail failed'));
  logger.info({ id: row.id, projectId: row.projectId }, 'release form signed');
  return publicRelease(token, meta.ip);
}

async function signedMails(row: ReleaseRow): Promise<void> {
  const owner = await prisma.user.findUnique({ where: { id: row.createdBy }, select: { email: true } });
  const when = row.signedAt ?? new Date();
  if (owner?.email) {
    await sendMail(owner.email, releaseSignedMail({ person: row.signedName ?? row.personName, project: row.terms.project, at: when, documentId: row.id.slice(0, 8).toUpperCase(), url: `${env.WEB_APP_URL}/dashboard/music-video/${row.projectId}`, forPerformer: false }));
  }
  if (row.personEmail && row.token) {
    await sendMail(row.personEmail, releaseSignedMail({ person: row.signedName ?? row.personName, project: row.terms.project, at: when, documentId: row.id.slice(0, 8).toUpperCase(), url: linkUrl(row.token), forPerformer: true }));
  }
}
