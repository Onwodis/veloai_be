/**
 * Project hand-overs (table project_offers, mig 057): send someone a copy of a project, transfer
 * its ownership, or duplicate it for yourself.
 *
 *   offer      the sender types the recipient's exchange ID (exchange/service.ts), sees whose it is,
 *              confirms on a warning page (types the project's name; a transfer also needs a fresh
 *              authenticator code) and sends. The recipient gets an email + an in-app alert.
 *   answer     nothing moves until the recipient accepts (choosing which of their workspaces it goes
 *              to; their storage must have room) or declines. Offers expire after 7 days; the sender
 *              can cancel until it is answered.
 *   copy       the clone engine (clone.ts) makes a complete, independent copy for the recipient
 *   transfer   the same copy, then the original is purged (rows, files, links, history). Inside the
 *              same workspace a transfer just changes the owner: nothing to copy.
 *   duplicate  a copy for yourself, in the same workspace, started at once
 * Jobs run in the API; the sweeper (every 2 min) expires old offers, retries offers waiting for the
 * project to be idle, and restarts a copy a restart interrupted (the half-made copy is purged first).
 */
import { copyTitle } from '../projects/names.js';
import { env } from '../config/env.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { resolveExchangeId } from '../exchange/service.js';
import { notify } from '../notices/service.js';
import { confirmTotp } from '../services/mfa.service.js';
import { sendMail } from '../services/mail/mail.service.js';
import { projectHandoverDoneMail, projectOfferAnsweredMail, projectOfferMail } from '../services/mail/templates.js';
import { isUnmetered } from '../services/token.service.js';
import { formatBytes, storageStatusFor } from '../storage/service.js';
import { purgeProject } from '../studio/service.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { charactersSentToMe } from '../musicvideo/characterShare.js';
import { busyReasons } from './busy.js';
import { cloneProject } from './clone.js';
import { requireBackup } from '../backup/service.js';

export type OfferKind = 'COPY' | 'TRANSFER';
export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'RUNNING' | 'DONE' | 'FAILED' | 'DECLINED' | 'CANCELED' | 'EXPIRED';
const OPEN: OfferStatus[] = ['PENDING', 'ACCEPTED', 'RUNNING'];
/** A copy that hasn't reported in this long was cut off by a restart: start it over. */
const STALE_MS = 5 * 60_000;
/** An accepted offer waits this long for the project to be idle, then gives up. */
const WAIT_LIMIT_MS = 24 * 3600_000;

interface OfferRow {
  id: string;
  kind: OfferKind;
  projectId: string | null;
  projectTitle: string;
  projectKind: string;
  fromUserId: string;
  fromWorkspaceId: string;
  toUserId: string;
  message: string;
  includeLikeness: boolean;
  sizeBytes: string;
  status: OfferStatus;
  targetWorkspaceId: string | null;
  newProjectId: string | null;
  progress: { step?: string; done?: number; total?: number; bytes?: number; heartbeat?: string; note?: string };
  error: string | null;
  expiresAt: Date;
  decidedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
}

interface ProjectRow {
  id: string;
  workspaceId: string;
  createdById: string | null;
  kind: string;
  title: string;
  deletedAt: Date | null;
}

const app = (path: string): string => `${env.WEB_APP_URL}${path}`;
const dateLabel = (date: Date): string => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const isDuplicate = (offer: Pick<OfferRow, 'fromUserId' | 'toUserId'>): boolean => offer.fromUserId === offer.toUserId;
const folder = (workspaceId: string, projectId: string): string => `workspaces/${workspaceId}/studio/${projectId}/`;

async function userName(userId: string): Promise<string> {
  const [row] = await sql<{ displayName: string }[]>`SELECT display_name FROM users WHERE id = ${userId}`;
  return row?.displayName ?? 'Someone';
}
async function userEmail(userId: string): Promise<string | null> {
  const [row] = await sql<{ email: string }[]>`SELECT email FROM users WHERE id = ${userId} AND deleted_at IS NULL`;
  return row?.email ?? null;
}
async function mail(userId: string, build: Parameters<typeof sendMail>[1]): Promise<void> {
  const email = await userEmail(userId);
  if (email) await sendMail(email, build).catch((error: unknown) => logger.warn({ err: error, userId, template: build.template }, 'hand-over email failed'));
}

async function projectSize(workspaceId: string, projectId: string): Promise<number> {
  const [row] = await sql<{ bytes: string }[]>`SELECT COALESCE(sum(bytes), 0)::text AS bytes FROM storage_objects WHERE key LIKE ${`${folder(workspaceId, projectId)}%`}`;
  return Number(row?.bytes ?? 0);
}

async function roleIn(userId: string, workspaceId: string): Promise<string | null> {
  const [row] = await sql<{ role: string }[]>`SELECT role::text FROM workspace_members WHERE workspace_id = ${workspaceId} AND user_id = ${userId}`;
  return row?.role ?? null;
}

async function loadProject(workspaceId: string, projectId: string): Promise<ProjectRow> {
  const [row] = await sql<ProjectRow[]>`SELECT id, workspace_id, created_by_id, kind, title, deleted_at FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId}`;
  if (!row || row.deletedAt) throw AppError.notFound('Project');
  return row;
}

/** Sending a project away (copy or ownership): its creator, a workspace owner, or the super admin. */
async function assertCanSend(auth: AuthContext, project: ProjectRow): Promise<void> {
  if (auth.role === 'SUPER_ADMIN') return;
  const role = await roleIn(auth.userId, project.workspaceId);
  if (!role) throw AppError.notFound('Project');
  if (project.createdById === auth.userId || role === 'OWNER') return;
  throw AppError.forbidden('Only the person who created this project (or the workspace owner) can send it to someone else.');
}

/* ------------------------------------------------------------------ the warning pages */

/** Everything the warning page explains before anything is sent. */
export async function handoverPreview(auth: AuthContext, workspaceId: string, projectId: string) {
  const role = auth.role === 'SUPER_ADMIN' ? 'OWNER' : await roleIn(auth.userId, workspaceId);
  if (!role) throw AppError.notFound('Project');
  const project = await loadProject(workspaceId, projectId);
  const [counts] = await sql<{ scenes: number; videos: number; characters: number; members: number }[]>`
    SELECT (SELECT count(*)::int FROM studio_scenes WHERE project_id = ${projectId}) AS scenes,
      (SELECT count(*)::int FROM studio_takes WHERE project_id = ${projectId} AND status = 'READY') AS videos,
      (SELECT count(*)::int FROM mv_characters WHERE project_id = ${projectId}) AS characters,
      (SELECT count(*)::int FROM workspace_members WHERE workspace_id = ${workspaceId} AND user_id <> ${auth.userId}) AS members`;
  const likeness = await sql<{ name: string; likenessUserId: string }[]>`
    SELECT name, likeness_user_id FROM mv_characters WHERE project_id = ${projectId} AND likeness_user_id IS NOT NULL`;
  const revocable = await sql<{ name: string; until: Date }[]>`
    SELECT c.name, s.redeemed_at + interval '48 hours' AS until FROM mv_characters c JOIN mv_character_shares s ON s.id = c.shared_from
    WHERE c.project_id = ${projectId} AND s.revoked_at IS NULL AND s.redeemed_at > now() - interval '48 hours'`;
  const open = await sql<(OfferRow & { toName: string })[]>`
    SELECT o.*, u.display_name AS to_name FROM project_offers o JOIN users u ON u.id = o.to_user_id
    WHERE o.project_id = ${projectId} AND o.status IN ${sql(OPEN)} AND o.from_user_id <> o.to_user_id ORDER BY o.created_at DESC`;
  let canSend = true;
  try {
    await assertCanSend(auth, project);
  } catch {
    canSend = false;
  }
  return {
    project: { id: project.id, title: project.title, kind: project.kind, mine: project.createdById === auth.userId },
    canSend,
    sizeBytes: await projectSize(workspaceId, projectId),
    scenes: counts?.scenes ?? 0,
    videos: counts?.videos ?? 0,
    characters: counts?.characters ?? 0,
    /** Teammates who lose access when the project is transferred out of this workspace. */
    teammates: counts?.members ?? 0,
    myLikeness: likeness.filter((row) => row.likenessUserId === auth.userId).map((row) => row.name),
    othersLikeness: likeness.filter((row) => row.likenessUserId !== auth.userId).map((row) => row.name),
    revocableCharacters: revocable.map((row) => ({ name: row.name, until: row.until.toISOString() })),
    busy: await busyReasons(projectId),
    openOffers: open.map((offer) => ({ id: offer.id, kind: offer.kind, status: offer.status, to: offer.toName, createdAt: offer.createdAt.toISOString() })),
    supported: project.kind !== 'COMMERCIAL',
  };
}

/* ------------------------------------------------------------------ sending */

export async function createOffer(
  auth: AuthContext,
  workspaceId: string,
  projectId: string,
  input: { kind: OfferKind; exchangeId: string; message: string; includeLikeness: boolean; confirmTitle: string; code?: string | undefined },
) {
  const project = await loadProject(workspaceId, projectId);
  await assertCanSend(auth, project);
  if (project.kind === 'COMMERCIAL') throw AppError.badRequest('Ads belong to a company and its products, so they can’t be sent to another account yet.');
  if (input.confirmTitle.trim().toLowerCase() !== project.title.trim().toLowerCase()) throw AppError.badRequest('Type the project’s name exactly to confirm.');
  const recipient = await resolveExchangeId(auth, input.exchangeId);
  // Sending it to someone else hands them the cloud copy (a copy for yourself doesn't need one).
  if (recipient.userId !== auth.userId) await requireBackup(projectId, 'send it to someone');
  if (input.kind === 'TRANSFER') {
    if (!input.code) throw AppError.badRequest('Enter the 6-digit code from your authenticator app to confirm the transfer.');
    await confirmTotp(auth.userId, input.code);
  }

  const preview = await handoverPreview(auth, workspaceId, projectId);
  if (preview.othersLikeness.length) {
    throw AppError.badRequest(`${preview.othersLikeness.join(', ')} ${preview.othersLikeness.length === 1 ? 'is' : 'are'} someone else’s own likeness (“This is me”): only they can hand it over. Turn it off on that character first.`);
  }
  if (preview.myLikeness.length && !input.includeLikeness) {
    throw AppError.badRequest(`${preview.myLikeness.join(', ')} ${preview.myLikeness.length === 1 ? 'is' : 'are'} your own likeness. Tick “Let my likeness go with it”, or turn “This is me” off on that character first.`);
  }
  if (preview.revocableCharacters.length) {
    const first = preview.revocableCharacters[0]!;
    throw AppError.badRequest(`${first.name} was shared with you and can still be taken back by its owner until ${new Date(first.until).toUTCString()}. Send the project after that.`);
  }
  if (input.kind === 'TRANSFER' && preview.busy.length) throw AppError.conflict(`Stop what is running first: ${preview.busy.join(', ')}.`);
  const open = await sql<{ kind: OfferKind; toUserId: string }[]>`SELECT kind, to_user_id FROM project_offers WHERE project_id = ${projectId} AND status IN ${sql(OPEN)} AND from_user_id <> to_user_id`;
  if (open.some((offer) => offer.kind === 'TRANSFER')) throw AppError.conflict('A transfer of this project is already waiting. Cancel it first.');
  if (input.kind === 'TRANSFER' && open.length) throw AppError.conflict('Copies of this project are still waiting to be accepted. Cancel them first, then transfer it.');
  if (open.some((offer) => offer.toUserId === recipient.userId)) throw AppError.conflict(`You already offered this project to ${recipient.name}. Cancel that offer to send a new one.`);

  const [offer] = await sql<OfferRow[]>`
    INSERT INTO project_offers (kind, project_id, project_title, project_kind, from_user_id, from_workspace_id, to_user_id, message, include_likeness, size_bytes)
    VALUES (${input.kind}, ${projectId}, ${project.title}, ${project.kind}, ${auth.userId}, ${workspaceId}, ${recipient.userId}, ${input.message.slice(0, 500)},
      ${input.includeLikeness && preview.myLikeness.length > 0}, ${preview.sizeBytes})
    RETURNING *`;
  const sender = await userName(auth.userId);
  await notify(recipient.userId, {
    kind: 'OFFER_RECEIVED',
    title: `${sender} ${input.kind === 'TRANSFER' ? 'wants to hand you' : 'sent you a copy of'} “${project.title}”`,
    body: `${input.kind === 'TRANSFER' ? 'Accept to become its owner' : 'Accept to get your own copy'} (${formatBytes(preview.sizeBytes)}). Nothing is copied until you accept.`,
    link: '/dashboard/handovers',
    data: { offerId: offer!.id },
  });
  void mail(
    recipient.userId,
    projectOfferMail({ from: sender, project: project.title, kind: input.kind, size: formatBytes(preview.sizeBytes), message: input.message, expires: dateLabel(offer!.expiresAt), url: app('/dashboard/handovers') }),
  );
  logger.info({ offerId: offer!.id, projectId, kind: input.kind, from: auth.userId, to: recipient.userId }, 'project offer sent');
  return { offer: await offerView(offer!, auth.userId) };
}

/* ------------------------------------------------------------------ the inbox */

async function offerView(row: OfferRow, viewerId: string) {
  const [fromName, toName] = await Promise.all([userName(row.fromUserId), userName(row.toUserId)]);
  const progress = row.progress ?? {};
  return {
    id: row.id,
    kind: isDuplicate(row) ? ('DUPLICATE' as const) : row.kind,
    status: row.status,
    direction: isDuplicate(row) ? ('self' as const) : row.toUserId === viewerId ? ('incoming' as const) : ('outgoing' as const),
    projectTitle: row.projectTitle,
    projectId: row.fromUserId === viewerId ? row.projectId : null,
    from: fromName,
    to: toName,
    message: row.message,
    includeLikeness: row.includeLikeness,
    sizeBytes: Number(row.sizeBytes),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    progress: {
      step: progress.step ?? null,
      done: progress.done ?? 0,
      total: progress.total ?? 0,
      percent: progress.total ? Math.round(((progress.done ?? 0) / progress.total) * 100) : row.status === 'DONE' ? 100 : 0,
      note: progress.note ?? null,
    },
    error: row.error,
    /** The project made for the recipient (only shown to them, once done). */
    newProjectId: row.status === 'DONE' && (row.toUserId === viewerId) ? row.newProjectId : null,
    targetWorkspaceId: row.status === 'DONE' && row.toUserId === viewerId ? row.targetWorkspaceId : null,
  };
}
export type OfferView = Awaited<ReturnType<typeof offerView>>;

export async function myHandovers(auth: AuthContext) {
  const rows = await sql<OfferRow[]>`
    SELECT * FROM project_offers WHERE (to_user_id = ${auth.userId} OR from_user_id = ${auth.userId})
    ORDER BY (status IN ('PENDING', 'ACCEPTED', 'RUNNING')) DESC, created_at DESC LIMIT 60`;
  const views = await Promise.all(rows.map((row) => offerView(row, auth.userId)));
  const workspaces = await sql<{ id: string; name: string; role: string }[]>`
    SELECT w.id, w.name, m.role::text FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ${auth.userId} AND m.role IN ('OWNER', 'EDITOR') ORDER BY (m.role = 'OWNER') DESC, m.created_at`;
  return {
    incoming: views.filter((view) => view.direction === 'incoming'),
    outgoing: views.filter((view) => view.direction !== 'incoming'),
    /** Characters sent to me by exchange ID, waiting to be loaded into one of my music videos. */
    characters: await charactersSentToMe(auth),
    /** Where an accepted project can go. */
    workspaces,
  };
}

export async function offerStatus(auth: AuthContext, offerId: string) {
  const [row] = await sql<OfferRow[]>`SELECT * FROM project_offers WHERE id = ${offerId} AND (to_user_id = ${auth.userId} OR from_user_id = ${auth.userId})`;
  if (!row) throw AppError.notFound('Offer');
  return { offer: await offerView(row, auth.userId) };
}

async function claimOpen(offerId: string, userId: string, column: 'to' | 'from'): Promise<OfferRow> {
  const [row] = await sql<OfferRow[]>`
    SELECT * FROM project_offers WHERE id = ${offerId} AND ${column === 'to' ? sql`to_user_id` : sql`from_user_id`} = ${userId} AND from_user_id <> to_user_id`;
  if (!row) throw AppError.notFound('Offer');
  if (row.status !== 'PENDING') throw AppError.conflict(`This offer is already ${row.status.toLowerCase()}.`);
  if (row.expiresAt.getTime() < Date.now()) {
    await sql`UPDATE project_offers SET status = 'EXPIRED' WHERE id = ${offerId} AND status = 'PENDING'`;
    throw AppError.conflict('This offer expired. Ask the sender to send it again.');
  }
  return row;
}

export async function acceptOffer(auth: AuthContext, offerId: string, input: { workspaceId?: string | undefined }) {
  const offer = await claimOpen(offerId, auth.userId, 'to');
  if (!offer.projectId) throw AppError.conflict('The sender deleted this project, so it can no longer be accepted.');
  const [workspace] = input.workspaceId
    ? await sql<{ id: string }[]>`SELECT workspace_id AS id FROM workspace_members WHERE user_id = ${auth.userId} AND workspace_id = ${input.workspaceId} AND role IN ('OWNER', 'EDITOR')`
    : await sql<{ id: string }[]>`SELECT workspace_id AS id FROM workspace_members WHERE user_id = ${auth.userId} AND role = 'OWNER' ORDER BY created_at LIMIT 1`;
  if (!workspace) throw AppError.badRequest('Choose one of your workspaces (one you own or can edit) for the project.');
  const [source] = await sql<ProjectRow[]>`SELECT id, workspace_id, created_by_id, kind, title, deleted_at FROM studio_projects WHERE id = ${offer.projectId}`;
  if (!source || source.deletedAt) throw AppError.conflict('The sender deleted this project, so it can no longer be accepted.');
  // Room for it: the files are counted to the recipient (even a transfer inside the same workspace).
  const size = await projectSize(source.workspaceId, source.id);
  if (!(await isUnmetered(auth))) {
    const status = await storageStatusFor(auth.userId);
    if (status.availableBytes < size) {
      throw new AppError(402, 'STORAGE_FULL', `This project needs ${formatBytes(size)} of storage and you have ${formatBytes(status.availableBytes)} free. Free up space or buy more storage, then accept again.`, {
        neededBytes: size,
        availableBytes: status.availableBytes,
      });
    }
  }
  const [accepted] = await sql<OfferRow[]>`
    UPDATE project_offers SET status = 'ACCEPTED', decided_at = now(), target_workspace_id = ${workspace.id}, size_bytes = ${size}, progress = ${json({ step: 'starting' })}
    WHERE id = ${offerId} AND status = 'PENDING' RETURNING *`;
  if (!accepted) throw AppError.conflict('This offer was just answered or cancelled.');
  const name = await userName(auth.userId);
  await notify(offer.fromUserId, {
    kind: 'OFFER_ANSWERED',
    title: `${name} accepted “${offer.projectTitle}”`,
    body: offer.kind === 'TRANSFER' ? 'It is being copied to their account; when that is done it leaves yours.' : 'Their copy is being made now. Yours is unchanged.',
    link: '/dashboard/handovers',
    data: { offerId },
  });
  void mail(offer.fromUserId, projectOfferAnsweredMail({ to: name, project: offer.projectTitle, kind: offer.kind, accepted: true, url: app('/dashboard/handovers') }));
  void runOffer(offerId);
  return { offer: await offerView(accepted, auth.userId) };
}

export async function declineOffer(auth: AuthContext, offerId: string) {
  const offer = await claimOpen(offerId, auth.userId, 'to');
  const [row] = await sql<OfferRow[]>`UPDATE project_offers SET status = 'DECLINED', decided_at = now() WHERE id = ${offerId} AND status = 'PENDING' RETURNING *`;
  if (!row) throw AppError.conflict('This offer was just answered or cancelled.');
  const name = await userName(auth.userId);
  await notify(offer.fromUserId, { kind: 'OFFER_ANSWERED', title: `${name} declined “${offer.projectTitle}”`, body: 'Nothing was copied. Your project is unchanged.', link: '/dashboard/handovers', data: { offerId } });
  void mail(offer.fromUserId, projectOfferAnsweredMail({ to: name, project: offer.projectTitle, kind: offer.kind, accepted: false, url: app('/dashboard/handovers') }));
  return { offer: await offerView(row, auth.userId) };
}

export async function cancelOffer(auth: AuthContext, offerId: string) {
  await claimOpen(offerId, auth.userId, 'from');
  const [row] = await sql<OfferRow[]>`UPDATE project_offers SET status = 'CANCELED', decided_at = now() WHERE id = ${offerId} AND status = 'PENDING' RETURNING *`;
  if (!row) throw AppError.conflict('The recipient just answered this offer.');
  return { offer: await offerView(row, auth.userId) };
}

/** "Duplicate": a copy for yourself in the same workspace, started at once. */
export async function duplicate(auth: AuthContext, workspaceId: string, projectId: string) {
  const role = auth.role === 'SUPER_ADMIN' ? 'OWNER' : await roleIn(auth.userId, workspaceId);
  if (!role || role === 'VIEWER') throw AppError.forbidden('You can view this workspace but not add projects to it.');
  const project = await loadProject(workspaceId, projectId);
  if (project.kind === 'COMMERCIAL') throw AppError.badRequest('Ads can’t be duplicated here yet.');
  const likeness = await sql<{ name: string }[]>`SELECT name FROM mv_characters WHERE project_id = ${projectId} AND likeness_user_id IS NOT NULL AND likeness_user_id <> ${auth.userId}`;
  if (likeness.length) throw AppError.badRequest(`${likeness.map((row) => row.name).join(', ')} is someone else’s own likeness: only they can copy it.`);
  const running = await sql`SELECT 1 FROM project_offers WHERE project_id = ${projectId} AND from_user_id = to_user_id AND status IN ${sql(OPEN)}`;
  if (running.length) throw AppError.conflict('A duplicate of this project is already being made.');
  const [offer] = await sql<OfferRow[]>`
    INSERT INTO project_offers (kind, project_id, project_title, project_kind, from_user_id, from_workspace_id, to_user_id, status, target_workspace_id, size_bytes, decided_at, progress)
    VALUES ('COPY', ${projectId}, ${project.title}, ${project.kind}, ${auth.userId}, ${workspaceId}, ${auth.userId}, 'ACCEPTED', ${workspaceId},
      ${await projectSize(workspaceId, projectId)}, now(), ${json({ step: 'starting' })})
    RETURNING *`;
  void runOffer(offer!.id);
  return { offer: await offerView(offer!, auth.userId) };
}

/* ------------------------------------------------------------------ the job */

const running = new Set<string>();

async function setProgress(offerId: string, progress: OfferRow['progress']): Promise<void> {
  await sql`UPDATE project_offers SET progress = ${json({ ...progress, heartbeat: new Date().toISOString() })} WHERE id = ${offerId}`.catch(() => undefined);
}

/** Runs an accepted offer to the end (or failure). Safe to call twice: only one run claims it. */
export async function runOffer(offerId: string): Promise<void> {
  if (running.has(offerId)) return;
  running.add(offerId);
  try {
    const [offer] = await sql<OfferRow[]>`
      UPDATE project_offers SET status = 'RUNNING', progress = ${json({ step: 'checking', heartbeat: new Date().toISOString() })}
      WHERE id = ${offerId} AND (status = 'ACCEPTED' OR (status = 'RUNNING' AND COALESCE((progress ->> 'heartbeat')::timestamptz, created_at) < now() - make_interval(secs => ${STALE_MS / 1000})))
      RETURNING *`;
    if (!offer) return;
    await execute(offer);
  } catch (error) {
    logger.error({ err: error, offerId }, 'project hand-over crashed');
  } finally {
    running.delete(offerId);
  }
}

async function execute(offer: OfferRow): Promise<void> {
  const fail = async (message: string): Promise<void> => {
    await sql`UPDATE project_offers SET status = 'FAILED', error = ${message.slice(0, 1000)}, finished_at = now() WHERE id = ${offer.id}`;
    const title = isDuplicate(offer) ? `Duplicating “${offer.projectTitle}” failed` : `Sending “${offer.projectTitle}” failed`;
    await notify(offer.fromUserId, { kind: 'HANDOVER_FAILED', title, body: `${message} Your project is unchanged.`, link: '/dashboard/handovers', data: { offerId: offer.id } });
    if (!isDuplicate(offer)) await notify(offer.toUserId, { kind: 'HANDOVER_FAILED', title: `“${offer.projectTitle}” could not be copied to you`, body: message, link: '/dashboard/handovers', data: { offerId: offer.id } });
  };
  // A copy interrupted by a restart: remove what it had made, then start over.
  if (offer.newProjectId) await purgeProject(offer.newProjectId).catch(() => undefined);
  if (!offer.projectId || !offer.targetWorkspaceId) return fail('The project no longer exists.');
  const [source] = await sql<ProjectRow[]>`SELECT id, workspace_id, created_by_id, kind, title, deleted_at FROM studio_projects WHERE id = ${offer.projectId}`;
  if (!source || source.deletedAt) return fail('The project was deleted before it could be copied.');

  const busy = await busyReasons(source.id);
  if (busy.length) {
    // Wait for the work to finish (the sweeper tries again), but not forever.
    if (Date.now() - (offer.decidedAt ?? offer.createdAt).getTime() > WAIT_LIMIT_MS) return fail(`It never stopped running (${busy.join(', ')}).`);
    await sql`UPDATE project_offers SET status = 'ACCEPTED', progress = ${json({ step: 'waiting', note: `Waiting for this to finish: ${busy.join(', ')}.`, heartbeat: new Date().toISOString() })} WHERE id = ${offer.id}`;
    return;
  }

  const duplicateOf = isDuplicate(offer);
  try {
    let newProjectId: string;
    if (offer.kind === 'TRANSFER' && offer.targetWorkspaceId === source.workspaceId) {
      // Same workspace: only the owner changes; files are re-counted to them.
      await sql.begin(async (tx) => {
        await tx`UPDATE studio_projects SET created_by_id = ${offer.toUserId}, updated_at = now() WHERE id = ${source.id}`;
        await tx`UPDATE storage_objects SET user_id = NULL WHERE key LIKE ${`${folder(source.workspaceId, source.id)}%`}`;
        await tx`DELETE FROM share_links WHERE project_id = ${source.id}`;
        await tx`DELETE FROM project_undo WHERE project_id = ${source.id} AND user_id = ${offer.fromUserId}`;
      });
      newProjectId = source.id;
    } else {
      await setProgress(offer.id, { step: 'copying', done: 0, total: 0 });
      const result = await cloneProject({
        sourceProjectId: source.id,
        targetWorkspaceId: offer.targetWorkspaceId,
        targetUserId: offer.toUserId,
        // A duplicate is named for its kind ("Music video copy", "Music video copy 2"); the owner renames it from its ⋯ menu.
        title: duplicateOf ? await copyTitle(source.kind, offer.targetWorkspaceId) : source.title,
        convertLikenessOf: offer.includeLikeness ? offer.fromUserId : null,
        keepWatermark: offer.kind === 'TRANSFER',
        onPlanned: async (id) => {
          await sql`UPDATE project_offers SET new_project_id = ${id} WHERE id = ${offer.id}`;
        },
        onProgress: (done, total, bytes) => setProgress(offer.id, { step: 'copying', done, total, bytes }),
      });
      newProjectId = result.newProjectId;
      if (offer.kind === 'TRANSFER') {
        await setProgress(offer.id, { step: 'removing the original', done: result.files, total: result.files });
        // The copy is complete and belongs to the recipient: if removing the original hiccups, it goes
        // to the bin instead (purged with its files by the daily job), never left in the sender's list.
        await purgeProject(source.id).catch(async (error: unknown) => {
          logger.warn({ err: error, projectId: source.id }, 'transferred original not purged; moved to the bin');
          await sql`UPDATE studio_projects SET deleted_at = now(), deleted_by_id = ${offer.fromUserId} WHERE id = ${source.id}`;
        });
      }
    }
    await sql`UPDATE project_offers SET status = 'DONE', new_project_id = ${newProjectId}, finished_at = now(), error = NULL, progress = progress || ${json({ step: 'done' })} WHERE id = ${offer.id}`;
    logger.info({ offerId: offer.id, kind: offer.kind, newProjectId }, 'project hand-over done');

    const link = `/dashboard/music-video/${newProjectId}`;
    if (duplicateOf) {
      await notify(offer.fromUserId, { kind: 'HANDOVER_DONE', title: `Your duplicate of “${source.title}” is ready`, body: 'Every scene, video, character and setting was copied. The original is unchanged.', link, data: { offerId: offer.id, projectId: newProjectId } });
      return;
    }
    const [fromName, toName] = await Promise.all([userName(offer.fromUserId), userName(offer.toUserId)]);
    await notify(offer.toUserId, {
      kind: 'HANDOVER_DONE',
      title: `“${source.title}” is in your account`,
      body: `${fromName} ${offer.kind === 'TRANSFER' ? 'handed this project over to you' : 'sent you this copy'}. It is yours to edit.`,
      link,
      data: { offerId: offer.id, projectId: newProjectId, workspaceId: offer.targetWorkspaceId },
    });
    await notify(offer.fromUserId, {
      kind: 'HANDOVER_DONE',
      title: offer.kind === 'TRANSFER' ? `“${source.title}” now belongs to ${toName}` : `${toName} has their copy of “${source.title}”`,
      body: offer.kind === 'TRANSFER' ? 'The project and its files left your account.' : 'Your own project is unchanged.',
      link: '/dashboard/handovers',
      data: { offerId: offer.id },
    });
    void mail(offer.toUserId, projectHandoverDoneMail({ project: source.title, kind: offer.kind, role: 'recipient', other: fromName, url: app(link) }));
    void mail(offer.fromUserId, projectHandoverDoneMail({ project: source.title, kind: offer.kind, role: 'sender', other: toName, url: app(offer.kind === 'TRANSFER' ? '/dashboard/music-video' : '/dashboard/handovers') }));
  } catch (error) {
    logger.error({ err: error, offerId: offer.id }, 'project hand-over failed');
    const quota = (error as { code?: string }).code === 'STORAGE_FULL' || (error as Error).message === 'STORAGE_QUOTA_EXCEEDED';
    await fail(quota ? 'The recipient’s storage filled up while copying.' : error instanceof AppError ? error.message : 'Copying the files failed (the storage service did not answer).');
  }
}

/** Every 2 minutes: expire old offers, retry the ones waiting for an idle project, restart interrupted copies. */
export async function sweepOffers(): Promise<string> {
  const expired = await sql`UPDATE project_offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at < now() RETURNING id`;
  const due = await sql<{ id: string }[]>`
    SELECT id FROM project_offers
    WHERE status = 'ACCEPTED' OR (status = 'RUNNING' AND COALESCE((progress ->> 'heartbeat')::timestamptz, created_at) < now() - make_interval(secs => ${STALE_MS / 1000}))
    ORDER BY created_at LIMIT 5`;
  for (const row of due) await runOffer(row.id);
  return `${expired.length} expired, ${due.length} run`;
}
