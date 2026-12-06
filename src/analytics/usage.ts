/**
 * Where people spend their tokens, their money and their time: shared by the project metrics
 * (projects/metrics.ts), the studio overview (studio/overviewStats.ts) and the super admin's user
 * profile (admin360/metrics.ts).
 *
 *   tokens   from the settled reservations (every task reserves, then settles at what it really
 *            used; the ledger's usage row for it carries the same amount): worked = everything
 *            settled, charged = what the wallet paid (unmetered work, the super admin's own, is
 *            worked but never charged). Each task names its project when it has one.
 *   money    successful payments; a token's price is what this account paid on average (kobo per
 *            token), so "where the money goes" is tokens charged × that price.
 *   time     engaged time from the page (POST /analytics/engagement): seconds only while the page
 *            is on screen and the person interacted in the last minute, per day, hour, area and
 *            project. Never inferred from API requests (polling would count an idle tab as work).
 */
import { z } from 'zod';
import { json, sql } from '../studio/sql.js';

export const NO_PROJECT = '00000000-0000-0000-0000-000000000000';

/** The app's areas (the page reports which one the person is in). */
export const AREAS = [
  'overview',
  'music-video',
  'lyric-video',
  'films',
  'ads',
  'reels',
  'create',
  'youtube',
  'likeness',
  'gallery',
  'projects',
  'moves',
  'storage',
  'billing',
  'links',
  'support',
  'account',
  'admin',
  'other',
] as const;
export type Area = (typeof AREAS)[number];

export const AREA_LABEL: Record<Area, string> = {
  overview: 'Overview',
  'music-video': 'Music videos',
  'lyric-video': 'Lyric videos',
  films: 'Films',
  ads: 'Ads',
  reels: 'Reels',
  create: 'Create',
  youtube: 'YouTube films',
  likeness: 'Likeness',
  gallery: 'Gallery',
  projects: 'Projects',
  moves: 'Moves',
  storage: 'Storage',
  billing: 'Billing & tokens',
  links: 'Share links',
  support: 'Support',
  account: 'Account',
  admin: 'Admin',
  other: 'Other',
};

/* ------------------------------------------------------------------ engaged time: recording */

const uuid = z.uuid();
export const engagementSchema = z.strictObject({
  slices: z
    .array(
      z.strictObject({
        day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        hour: z.number().int().min(0).max(23),
        area: z.enum(AREAS),
        projectId: uuid.nullable().optional(),
        seconds: z.number().int().min(1).max(3600),
        actions: z.number().int().min(0).max(100_000),
      }),
    )
    .min(1)
    .max(48),
});

/** Adds what the page counted (one statement for every slice; a day far from today is ignored). */
export async function recordEngagement(userId: string, input: z.infer<typeof engagementSchema>): Promise<void> {
  const today = Date.now();
  const slices = input.slices.filter((slice) => Math.abs(new Date(`${slice.day}T12:00:00Z`).getTime() - today) < 2.5 * 86_400_000);
  if (!slices.length || Date.now() < engagementMissingUntil) return;
  const rows = slices.map((slice) => ({ day: slice.day, hour: slice.hour, area: slice.area, project: slice.projectId ?? NO_PROJECT, seconds: slice.seconds, actions: slice.actions }));
  await sql`
    INSERT INTO user_engagement (user_id, day, hour, area, project_id, seconds, actions)
    SELECT ${userId}::uuid, (item->>'day')::date, (item->>'hour')::smallint, item->>'area', (item->>'project')::uuid, (item->>'seconds')::int, (item->>'actions')::int
    FROM jsonb_array_elements(${json(rows)}::jsonb) AS item
    ON CONFLICT (user_id, day, hour, area, project_id)
    DO UPDATE SET seconds = user_engagement.seconds + EXCLUDED.seconds, actions = user_engagement.actions + EXCLUDED.actions, updated_at = now()`.catch((error: unknown) => {
    // The table comes with migration 070: until it is applied the time is dropped quietly.
    if ((error as { code?: string }).code === '42P01') engagementMissingUntil = Date.now() + 10 * 60_000;
    else throw error;
  });
}
let engagementMissingUntil = 0;

/* ------------------------------------------------------------------ engaged time: reading */

export interface TimeFilter {
  userIds?: string[];
  projectId?: string;
  since: Date;
}

const timeWhere = (filter: TimeFilter) =>
  sql`day >= ${filter.since.toISOString().slice(0, 10)}::date
    ${filter.userIds ? sql`AND user_id = ANY(${filter.userIds}::uuid[])` : sql``}
    ${filter.projectId ? sql`AND project_id = ${filter.projectId}::uuid` : sql``}`;

/** Engaged time: per day, per area, per weekday × hour, per project, and the totals. */
export async function engagedTime(filter: TimeFilter) {
  try {
    return await readEngagedTime(filter);
  } catch (error) {
    // Before migration 070 (user_engagement) is applied: no time yet, never a broken page.
    if ((error as { code?: string }).code === '42P01') return readEngagedTime(filter, true);
    throw error;
  }
}

async function readEngagedTime(filter: TimeFilter, missing = false) {
  const where = timeWhere(filter);
  const none = <T,>(): Promise<T[]> => Promise.resolve([]);
  if (missing) {
    const [daily, areas, heat, projects, totals] = await Promise.all([none<{ day: string; seconds: number; actions: number }>(), none<{ area: Area; seconds: number }>(), none<{ weekday: number; hour: number; seconds: number }>(), none<{ projectId: string; title: string | null; kind: string | null; seconds: number }>(), none<{ seconds: number; actions: number; days: number }>()]);
    return shapeTime(daily, areas, heat, projects, totals);
  }
  const [daily, areas, heat, projects, totals] = await Promise.all([
    sql<{ day: string; seconds: number; actions: number }[]>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(seconds)::int AS seconds, sum(actions)::int AS actions FROM user_engagement WHERE ${where} GROUP BY 1 ORDER BY 1`,
    sql<{ area: Area; seconds: number }[]>`SELECT area, sum(seconds)::int AS seconds FROM user_engagement WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`,
    sql<{ weekday: number; hour: number; seconds: number }[]>`
      SELECT extract(isodow FROM day)::int AS weekday, hour::int AS hour, sum(seconds)::int AS seconds FROM user_engagement WHERE ${where} GROUP BY 1, 2`,
    sql<{ projectId: string; title: string | null; kind: string | null; seconds: number }[]>`
      SELECT e.project_id, p.title, p.kind, sum(e.seconds)::int AS seconds FROM user_engagement e LEFT JOIN studio_projects p ON p.id = e.project_id
      WHERE ${where} AND e.project_id <> ${NO_PROJECT}::uuid GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 8`,
    sql<{ seconds: number; actions: number; days: number }[]>`
      SELECT coalesce(sum(seconds), 0)::int AS seconds, coalesce(sum(actions), 0)::int AS actions, count(DISTINCT day)::int AS days FROM user_engagement WHERE ${where}`,
  ]);
  return shapeTime(daily, areas, heat, projects, totals);
}

function shapeTime(
  daily: { day: string; seconds: number; actions: number }[],
  areas: { area: Area; seconds: number }[],
  heat: { weekday: number; hour: number; seconds: number }[],
  projects: { projectId: string; title: string | null; kind: string | null; seconds: number }[],
  totals: { seconds: number; actions: number; days: number }[],
) {
  const total = totals[0] ?? { seconds: 0, actions: 0, days: 0 };
  return {
    seconds: total.seconds,
    activeDays: total.days,
    /** Interactions per engaged minute: how hands-on the time was. */
    intensity: total.seconds ? +(total.actions / (total.seconds / 60)).toFixed(1) : 0,
    daily,
    areas: areas.map((row) => ({ area: row.area, label: AREA_LABEL[row.area] ?? row.area, seconds: row.seconds })),
    heat: Array.from({ length: 7 }, (_, weekday) => Array.from({ length: 24 }, (__, hour) => heat.find((row) => row.weekday === weekday + 1 && row.hour === hour)?.seconds ?? 0)),
    projects: projects.map((row) => ({ projectId: row.projectId, title: row.title ?? 'A deleted project', kind: row.kind, seconds: row.seconds })),
  };
}
export type EngagedTime = Awaited<ReturnType<typeof engagedTime>>;

/* ------------------------------------------------------------------ tokens and money */

/** What a task's tokens were spent on, for people (the project's kind decides studio work). */
export const SPEND_GROUP = sql`CASE
  WHEN r.task_type IN ('STUDIO_TAKES', 'STUDIO_IDENTITY') AND p.kind = 'MUSIC_VIDEO' THEN 'Music video · shots'
  WHEN r.task_type IN ('STUDIO_ASSEMBLY', 'MV_QUICK_CLIP', 'MV_MIX') AND p.kind = 'MUSIC_VIDEO' THEN 'Music video · master & clips'
  WHEN r.task_type = 'MV_CASTING' OR r.task_type = 'MV_CHARACTER_PHOTOS' THEN 'Music video · cast'
  WHEN r.task_type LIKE 'MV\\_%' OR r.task_type = 'STUDIO_DIRECTOR' AND p.kind = 'MUSIC_VIDEO' THEN 'Music video · writing & planning'
  WHEN r.task_type IN ('LYRIC_VIDEO', 'LYRIC_FIX') THEN 'Lyric videos'
  WHEN r.task_type LIKE 'AD\\_%' OR p.kind = 'COMMERCIAL' THEN 'Ads'
  WHEN r.task_type LIKE 'STUDIO\\_%' THEN 'Films'
  WHEN r.task_type LIKE 'REEL\\_%' THEN 'Reels'
  WHEN r.task_type LIKE 'CREATE\\_%' THEN 'Create'
  WHEN r.task_type LIKE 'LIKENESS%' THEN 'Likeness'
  WHEN r.task_type = 'CLOUD_BACKUP' THEN 'Cloud backup'
  WHEN r.task_type LIKE 'YOUTUBE%' THEN 'YouTube films'
  WHEN r.task_type IN ('WATERMARK_REMOVAL', 'PORTRAIT_DOWNLOAD') THEN 'Downloads & watermark'
  ELSE 'Other' END`;

export interface SpendFilter {
  workspaceIds: string[];
  projectId?: string;
  since: Date;
}

/** Tokens charged and worked (settled reservations), by group, by task, by day, and the costliest projects. */
export async function tokenSpend(filter: SpendFilter) {
  const ws = filter.workspaceIds;
  const project = filter.projectId ? sql`AND r.input->>'projectId' = ${filter.projectId}` : sql``;
  const [groups, tasks, daily, projects, worked] = await Promise.all([
    sql<{ label: string; tokens: number; worked: number; count: number }[]>`
      SELECT ${SPEND_GROUP} AS label, coalesce(sum(r.actual) FILTER (WHERE NOT r.unmetered), 0)::int AS tokens, coalesce(sum(r.actual), 0)::int AS worked, count(*)::int AS count
      FROM token_reservations r LEFT JOIN studio_projects p ON p.id::text = r.input->>'projectId'
      WHERE r.workspace_id = ANY(${ws}::uuid[]) AND r.status = 'SETTLED' AND r.created_at >= ${filter.since} ${project}
      GROUP BY 1 ORDER BY 3 DESC`,
    sql<{ task: string; tokens: number; worked: number; count: number }[]>`
      SELECT r.task_type AS task, coalesce(sum(r.actual) FILTER (WHERE NOT r.unmetered), 0)::int AS tokens, coalesce(sum(r.actual), 0)::int AS worked, count(*)::int AS count
      FROM token_reservations r WHERE r.workspace_id = ANY(${ws}::uuid[]) AND r.status = 'SETTLED' AND r.created_at >= ${filter.since} ${project}
      GROUP BY 1 ORDER BY 3 DESC`,
    sql<{ day: string; charged: number; worked: number }[]>`
      SELECT to_char(date_trunc('day', r.closed_at), 'YYYY-MM-DD') AS day, coalesce(sum(r.actual) FILTER (WHERE NOT r.unmetered), 0)::int AS charged, coalesce(sum(r.actual), 0)::int AS worked
      FROM token_reservations r WHERE r.workspace_id = ANY(${ws}::uuid[]) AND r.status = 'SETTLED' AND r.closed_at >= ${filter.since} ${project}
      GROUP BY 1 ORDER BY 1`,
    filter.projectId
      ? Promise.resolve([] as { title: string; kind: string; worked: number }[])
      : sql<{ title: string; kind: string; worked: number }[]>`
          SELECT p.title, p.kind, sum(r.actual)::int AS worked FROM token_reservations r JOIN studio_projects p ON p.id::text = r.input->>'projectId'
          WHERE r.workspace_id = ANY(${ws}::uuid[]) AND r.status = 'SETTLED' AND r.created_at >= ${filter.since}
          GROUP BY 1, 2 ORDER BY 3 DESC NULLS LAST LIMIT 8`,
    sql<{ worked: number; charged: number; held: number }[]>`
      SELECT coalesce(sum(actual) FILTER (WHERE status = 'SETTLED'), 0)::int AS worked,
        coalesce(sum(actual) FILTER (WHERE status = 'SETTLED' AND NOT unmetered), 0)::int AS charged,
        coalesce(sum(estimated) FILTER (WHERE status = 'HELD'), 0)::int AS held
      FROM token_reservations r WHERE r.workspace_id = ANY(${ws}::uuid[]) AND r.created_at >= ${filter.since} ${project}`,
  ]);
  return {
    charged: worked[0]?.charged ?? 0,
    worked: worked[0]?.worked ?? 0,
    held: worked[0]?.held ?? 0,
    groups: groups.filter((row) => row.worked > 0),
    tasks,
    daily,
    projects,
  };
}

/** Successful token purchases (test-mode ones counted and shown apart): totals, per month, the price of a token, and the payment funnel. */
export async function purchases(filter: { workspaceIds?: string[]; userId?: string; since?: Date }) {
  const who = filter.userId ? sql`user_id = ${filter.userId}::uuid` : sql`workspace_id = ANY(${filter.workspaceIds ?? []}::uuid[])`;
  const since = filter.since ? sql`AND created_at >= ${filter.since}` : sql``;
  const [months, statuses, totals, channels] = await Promise.all([
    sql<{ month: string; amount: number; tokens: number; count: number }[]>`
      SELECT to_char(date_trunc('month', coalesce(paid_at, created_at)), 'YYYY-MM') AS month, sum(amount)::float8 AS amount, sum(tokens)::int AS tokens, count(*)::int AS count
      FROM payments WHERE ${who} AND status = 'SUCCESS' ${since} GROUP BY 1 ORDER BY 1`,
    sql<{ status: string; count: number; amount: number }[]>`SELECT status, count(*)::int AS count, sum(amount)::float8 AS amount FROM payments WHERE ${who} ${since} GROUP BY 1`,
    sql<{ amount: number; tokens: number; count: number; first: Date | null; last: Date | null; currency: string | null; testAmount: number }[]>`
      SELECT coalesce(sum(amount), 0)::float8 AS amount, coalesce(sum(tokens), 0)::int AS tokens, count(*)::int AS count, min(coalesce(paid_at, created_at)) AS first, max(coalesce(paid_at, created_at)) AS last,
        max(currency) AS currency, coalesce(sum(amount) FILTER (WHERE mode = 'TEST'), 0)::float8 AS test_amount
      FROM payments WHERE ${who} AND status = 'SUCCESS' ${since}`,
    sql<{ channel: string; count: number }[]>`SELECT coalesce(channel, 'unknown') AS channel, count(*)::int AS count FROM payments WHERE ${who} AND status = 'SUCCESS' ${since} GROUP BY 1 ORDER BY 2 DESC`,
  ]);
  const total = totals[0] ?? { amount: 0, tokens: 0, count: 0, first: null, last: null, currency: null, testAmount: 0 };
  return {
    /** Minor units (kobo), successful payments. */
    amount: total.amount,
    /** Of which paid in the provider's test mode (no real money). */
    testAmount: total.testAmount,
    tokens: total.tokens,
    count: total.count,
    currency: total.currency ?? 'NGN',
    firstAt: total.first?.toISOString() ?? null,
    lastAt: total.last?.toISOString() ?? null,
    /** Minor units per token this account paid on average (null before a first purchase). */
    perToken: total.tokens ? total.amount / total.tokens : null,
    months,
    statuses,
    channels,
  };
}
export type Purchases = Awaited<ReturnType<typeof purchases>>;
