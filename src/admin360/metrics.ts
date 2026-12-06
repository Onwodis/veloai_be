/**
 * Super admin: one person's usage, performance and behaviour (the Metrics tab of their profile).
 * Everything is measured from what they did; nothing is guessed about them as a person.
 *
 *   money        purchases per month, payment funnel (paid / abandoned / failed), average price per
 *                token, when they top up (the balance they had left when buying)
 *   tokens       charged and worked per area and per day (analytics/usage.ts)
 *   time         engaged time (only on screen and interacting) per area, project and hour, against
 *                how long the app was open (sessions from their requests): attention = the share
 *                of open time spent actually working
 *   output       projects started / exported, takes ready / failed / cancelled, review scores
 *   signals      behaviour scales 0-100, each from named events, each explained in one line:
 *                persistence, perfectionism, patience, exploration, focus, consistency, frustration,
 *                purchase confidence, night work, guidance (how much they lean on the director)
 *   lifecycle    recency / frequency / money segment and a churn risk with its reasons
 */
import { sql } from '../studio/sql.js';
import { AREA_LABEL, engagedTime, purchases, tokenSpend, type Area } from '../analytics/usage.js';

const DAY = 86_400_000;
const WINDOW_DAYS = 90;
const clamp = (value: number): number => Math.round(Math.min(100, Math.max(0, value)));

/** Requests of this person grouped into sessions (a 30-minute gap starts a new one). */
async function sessionsOf(userId: string, since: Date) {
  return sql<{ start: Date; end: Date; requests: number; errors: number; failures: number }[]>`
    WITH r AS (
      SELECT created_at, status_code, lag(created_at) OVER (ORDER BY created_at) AS prev
      FROM activity_logs WHERE user_id = ${userId} AND created_at >= ${since}
        -- What a page asks on its own (balance, notices, status checks) never keeps a session alive.
        AND NOT (method = 'GET' AND path ~ '(/tokens/wallet|/me/notices|/overview-stats|/backups/[^/]+$|/pushes/[^/]+$|/clips/[^/]+$|/prologue$|/lyric-video$|/captures$|/storage/?$|/me/device)')
    ), s AS (
      SELECT *, sum(CASE WHEN prev IS NULL OR created_at - prev > interval '30 minutes' THEN 1 ELSE 0 END) OVER (ORDER BY created_at) AS session FROM r
    )
    SELECT min(created_at) AS start, max(created_at) AS end, count(*)::int AS requests,
      count(*) FILTER (WHERE status_code BETWEEN 400 AND 499 AND status_code NOT IN (401, 404))::int AS errors,
      count(*) FILTER (WHERE status_code >= 500)::int AS failures
    FROM s GROUP BY session ORDER BY 1`;
}

/** "Mozilla/5.0 (iPhone…) … Safari" → { device: 'Phone', browser: 'Safari' }. */
function deviceOf(agent: string): { device: string; browser: string } {
  const device = /ipad|tablet/i.test(agent) ? 'Tablet' : /mobile|iphone|android/i.test(agent) ? 'Phone' : 'Computer';
  const browser = /edg\//i.test(agent) ? 'Edge' : /opr\/|opera/i.test(agent) ? 'Opera' : /firefox|fxios/i.test(agent) ? 'Firefox' : /chrome|crios/i.test(agent) ? 'Chrome' : /safari/i.test(agent) ? 'Safari' : 'Other';
  return { device, browser };
}

export async function userMetrics(userId: string) {
  const since = new Date(Date.now() - WINDOW_DAYS * DAY);
  const memberships = await sql<{ workspaceId: string }[]>`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId}`;
  const workspaceIds = memberships.map((row) => row.workspaceId);

  const [money, spend, time, sessions, agents, projects, takes, retries, topUps, messages, lastSeenRows, tickets] = await Promise.all([
    purchases({ userId }),
    tokenSpend({ workspaceIds, since }),
    engagedTime({ userIds: [userId], since }),
    sessionsOf(userId, since),
    sql<{ agent: string; count: number }[]>`
      SELECT user_agent AS agent, count(*)::int AS count FROM activity_logs WHERE user_id = ${userId} AND created_at >= ${since} AND user_agent IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 40`,
    sql<{ kind: string; total: number; exported: number; stale: number; avgDaysToExport: number | null }[]>`
      SELECT kind, count(*)::int AS total, count(output_key)::int AS exported,
        count(*) FILTER (WHERE output_key IS NULL AND updated_at < now() - interval '14 days')::int AS stale,
        avg(extract(epoch FROM finished_at - created_at) / 86400) FILTER (WHERE output_key IS NOT NULL AND finished_at > created_at)::float8 AS avg_days_to_export
      FROM studio_projects WHERE created_by_id = ${userId} AND deleted_at IS NULL GROUP BY 1`,
    sql<{ status: string; count: number; avgScore: number | null; picked: number }[]>`
      SELECT t.status, count(*)::int AS count, avg((t.review->>'score')::int) FILTER (WHERE t.review->>'status' = 'DONE')::float8 AS avg_score,
        count(*) FILTER (WHERE s.selected_take_id = t.id)::int AS picked
      FROM studio_takes t JOIN studio_projects p ON p.id = t.project_id LEFT JOIN studio_scenes s ON s.id = t.scene_id
      WHERE p.created_by_id = ${userId} AND t.created_at >= ${since} GROUP BY 1`,
    // After a failed take: did they try the scene again within 30 minutes?
    sql<{ failures: number; retried: number }[]>`
      SELECT count(*)::int AS failures, count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM studio_takes n WHERE n.scene_id = f.scene_id AND n.created_at > f.created_at AND n.created_at < coalesce(f.finished_at, f.created_at) + interval '30 minutes'))::int AS retried
      FROM studio_takes f JOIN studio_projects p ON p.id = f.project_id WHERE p.created_by_id = ${userId} AND f.status = 'FAILED' AND f.created_at >= ${since}`,
    // The balance left when they bought (the ledger's balance before the purchase).
    sql<{ before: number }[]>`
      SELECT (balance_after - amount)::int AS before FROM token_ledger WHERE workspace_id = ANY(${workspaceIds}::uuid[]) AND type = 'PURCHASE' ORDER BY created_at DESC LIMIT 20`,
    sql<{ projects: number; messages: number }[]>`
      SELECT count(DISTINCT m.project_id)::int AS projects, count(*)::int AS messages FROM mv_messages m JOIN studio_projects p ON p.id = m.project_id
      WHERE p.created_by_id = ${userId} AND m.author = 'CREATOR' AND m.created_at >= ${since}`.catch(() => [{ projects: 0, messages: 0 }]),
    sql<{ at: Date | null }[]>`
      SELECT greatest((SELECT max(created_at) FROM activity_logs WHERE user_id = ${userId}), (SELECT max(updated_at) FROM user_engagement WHERE user_id = ${userId}), (SELECT last_login_at FROM users WHERE id = ${userId})) AS at`.catch(
      // Before migration 070 (no user_engagement yet).
      () => sql<{ at: Date | null }[]>`SELECT greatest((SELECT max(created_at) FROM activity_logs WHERE user_id = ${userId}), (SELECT last_login_at FROM users WHERE id = ${userId})) AS at`,
    ),
    sql<{ count: number }[]>`SELECT count(*)::int AS count FROM support_tickets WHERE user_id = ${userId} AND created_at >= ${since}`.catch(() => [{ count: 0 }]),
  ]);

  /* ---- time: open (sessions) vs engaged */
  const sessionMinutes = sessions.map((session) => Math.max(1, (session.end.getTime() - session.start.getTime()) / 60_000 + 1));
  const openSeconds = Math.round(sessionMinutes.reduce((sum, value) => sum + value, 0) * 60);
  const sessionDaily = new Map<string, { sessions: number; minutes: number }>();
  sessions.forEach((session, index) => {
    const day = session.start.toISOString().slice(0, 10);
    const item = sessionDaily.get(day) ?? { sessions: 0, minutes: 0 };
    item.sessions += 1;
    item.minutes += sessionMinutes[index]!;
    sessionDaily.set(day, item);
  });
  const calendar = Array.from({ length: WINDOW_DAYS }, (_, index) => new Date(Date.now() - (WINDOW_DAYS - 1 - index) * DAY).toISOString().slice(0, 10));
  const engagedBy = new Map(time.daily.map((row) => [row.day, row.seconds]));
  const spendBy = new Map(spend.daily.map((row) => [row.day, row]));
  const daily = calendar.map((day) => ({
    day,
    engaged: Math.round((engagedBy.get(day) ?? 0) / 60),
    open: Math.round(sessionDaily.get(day)?.minutes ?? 0),
    sessions: sessionDaily.get(day)?.sessions ?? 0,
    tokens: spendBy.get(day)?.worked ?? 0,
  }));
  const activeDay = (row: (typeof daily)[number]): boolean => row.sessions > 0 || row.engaged > 0;
  const last28 = daily.slice(-28).filter(activeDay).length;
  const last14 = daily.slice(-14).filter(activeDay).length;
  const prior14 = daily.slice(-28, -14).filter(activeDay).length;
  let streak = 0;
  for (let index = daily.length - 1; index >= 0 && activeDay(daily[index]!); index -= 1) streak += 1;

  /* ---- devices */
  const devices = new Map<string, number>();
  const browsers = new Map<string, number>();
  for (const row of agents) {
    const { device, browser } = deviceOf(row.agent);
    devices.set(device, (devices.get(device) ?? 0) + row.count);
    browsers.set(browser, (browsers.get(browser) ?? 0) + row.count);
  }

  /* ---- output */
  const takeCount = (status: string): number => takes.find((row) => row.status === status)?.count ?? 0;
  const ready = takeCount('READY');
  const failed = takeCount('FAILED');
  const canceled = takeCount('CANCELED');
  const picked = takes.reduce((sum, row) => sum + row.picked, 0);
  const readyScore = takes.find((row) => row.status === 'READY')?.avgScore ?? null;
  const started = projects.reduce((sum, row) => sum + row.total, 0);
  const exported = projects.reduce((sum, row) => sum + row.exported, 0);
  const stale = projects.reduce((sum, row) => sum + row.stale, 0);
  const sessionErrors = sessions.reduce((sum, session) => sum + session.errors + session.failures, 0);
  const requests = sessions.reduce((sum, session) => sum + session.requests, 0);

  /* ---- behaviour signals (0-100), each from named events */
  const attempted = money.statuses.reduce((sum, row) => sum + row.count, 0);
  const paid = money.statuses.find((row) => row.status === 'SUCCESS')?.count ?? 0;
  const nightSeconds = time.heat.reduce((sum, row) => sum + row.filter((_, hour) => hour >= 22 || hour < 5).reduce((a, b) => a + b, 0), 0);
  const topArea = time.areas[0];
  const usedAreas = new Set([...time.areas.map((row) => row.area), ...spend.groups.map((row) => row.label)]);
  const signals = [
    {
      key: 'persistence',
      label: 'Persistence',
      value: retries[0]?.failures ? clamp(((retries[0].retried ?? 0) / retries[0].failures) * 100) : null,
      meaning: retries[0]?.failures ? `${retries[0].retried} of ${retries[0].failures} failed shots tried again within 30 min` : 'No failed shots yet',
    },
    {
      key: 'perfectionism',
      label: 'Perfectionism',
      value: picked ? clamp(((ready / picked - 1) / 4) * 100) : null,
      meaning: picked ? `${(ready / picked).toFixed(1)} finished takes per shot kept` : 'No shot picked yet',
    },
    {
      key: 'patience',
      label: 'Patience',
      value: ready + canceled ? clamp(100 - (canceled / (ready + canceled + failed)) * 250) : null,
      meaning: ready + canceled ? `${canceled} of ${ready + canceled + failed} shots stopped before they finished` : 'No shots yet',
    },
    {
      key: 'exploration',
      label: 'Exploration',
      value: clamp((usedAreas.size / 9) * 100),
      meaning: `${usedAreas.size} areas or kinds of work used`,
    },
    {
      key: 'focus',
      label: 'Focus',
      value: time.seconds && topArea ? clamp((topArea.seconds / time.seconds) * 100) : null,
      meaning: topArea ? `${Math.round((topArea.seconds / Math.max(1, time.seconds)) * 100)}% of working time in ${topArea.label}` : 'No engaged time recorded yet',
    },
    {
      key: 'consistency',
      label: 'Consistency',
      value: clamp((last28 / 28) * 100 * 1.6),
      meaning: `Active ${last28} of the last 28 days${streak > 1 ? ` · ${streak}-day streak` : ''}`,
    },
    {
      key: 'frustration',
      label: 'Frustration',
      value: sessions.length ? clamp(((failed + canceled + sessionErrors / 4) / Math.max(1, sessions.length)) * 25) : null,
      meaning: `${failed} failed and ${canceled} stopped shots, ${sessionErrors} errors over ${sessions.length} sessions`,
    },
    {
      key: 'confidence',
      label: 'Purchase confidence',
      value: attempted ? clamp((paid / attempted) * 100) : null,
      meaning: attempted ? `${paid} of ${attempted} checkouts paid` : 'Never opened a checkout',
    },
    {
      key: 'night',
      label: 'Night work',
      value: time.seconds ? clamp((nightSeconds / time.seconds) * 100 * 2) : null,
      meaning: time.seconds ? `${Math.round((nightSeconds / time.seconds) * 100)}% of working time between 22:00 and 05:00` : 'No engaged time recorded yet',
    },
    {
      key: 'guidance',
      label: 'Leans on the director',
      value: messages[0]?.projects ? clamp(((messages[0].messages ?? 0) / messages[0].projects / 30) * 100) : null,
      meaning: messages[0]?.projects ? `${messages[0].messages} messages to the director over ${messages[0].projects} project${messages[0].projects === 1 ? '' : 's'}` : 'Has not talked to the director',
    },
  ];

  /* ---- lifecycle: recency, frequency, money; churn risk with reasons */
  const lastSeen = lastSeenRows[0]?.at ?? null;
  const recencyDays = lastSeen ? Math.floor((Date.now() - lastSeen.getTime()) / DAY) : null;
  const lifetimeMoney = money.amount - money.testAmount;
  const segment =
    recencyDays === null
      ? 'Never active'
      : started === 0 && recencyDays <= 14
        ? 'New'
        : recencyDays <= 7 && last28 >= 8 && lifetimeMoney > 0
          ? 'Champion'
          : recencyDays <= 14 && last28 >= 4
            ? lifetimeMoney > 0
              ? 'Loyal'
              : 'Promising'
            : recencyDays <= 30
              ? 'Needs attention'
              : recencyDays <= 60
                ? 'At risk'
                : 'Hibernating';
  const reasons: string[] = [];
  let risk = 0;
  if (recencyDays !== null && recencyDays > 7) {
    risk += Math.min(45, recencyDays * 1.5);
    reasons.push(`Not seen for ${recencyDays} days`);
  }
  if (prior14 > 0 && last14 < prior14) {
    risk += Math.min(25, ((prior14 - last14) / prior14) * 25);
    reasons.push(`Active ${last14} days in the last two weeks, ${prior14} the two before`);
  }
  if (failed + canceled > ready && failed + canceled >= 3) {
    risk += 15;
    reasons.push('More shots failed or stopped than finished');
  }
  if (stale > 0) {
    risk += Math.min(10, stale * 3);
    reasons.push(`${stale} project${stale === 1 ? '' : 's'} untouched for two weeks`);
  }
  if (attempted > paid && attempted - paid >= 2) {
    risk += 5;
    reasons.push(`${attempted - paid} checkouts not completed`);
  }
  const befores = topUps.map((row) => row.before);

  return {
    windowDays: WINDOW_DAYS,
    money: {
      ...money,
      /** The balance left when they bought, on average (low = buys when they run out). */
      topUpAt: befores.length ? Math.round(befores.reduce((sum, value) => sum + value, 0) / befores.length) : null,
    },
    tokens: {
      charged: spend.charged,
      worked: spend.worked,
      held: spend.held,
      groups: spend.groups.map((row) => ({ label: row.label, value: row.worked, charged: row.tokens })),
      projects: spend.projects.map((row) => ({ label: row.title, value: row.worked, detail: row.kind })),
      tasks: spend.tasks.map((row) => ({ label: row.task, value: row.worked })),
    },
    time: {
      engagedSeconds: time.seconds,
      openSeconds,
      /** Share of the time the app was open that was spent working (null without both). */
      attention: openSeconds && time.seconds ? clamp((time.seconds / openSeconds) * 100) : null,
      intensity: time.intensity,
      sessions: sessions.length,
      avgSessionMinutes: sessions.length ? Math.round(sessionMinutes.reduce((a, b) => a + b, 0) / sessions.length) : 0,
      longestSessionMinutes: sessions.length ? Math.round(Math.max(...sessionMinutes)) : 0,
      activeDays28: last28,
      streak,
      areas: time.areas.map((row) => ({ label: AREA_LABEL[row.area as Area] ?? row.label, value: row.seconds })),
      projects: time.projects.map((row) => ({ label: row.title, value: row.seconds })),
      heat: time.heat,
      sessionLengths: [
        { label: '< 5 min', max: 5 },
        { label: '5–15', max: 15 },
        { label: '15–30', max: 30 },
        { label: '30–60', max: 60 },
        { label: '1–2 h', max: 120 },
        { label: '2 h +', max: Infinity },
      ].map((bucket, index, all) => ({ label: bucket.label, value: sessionMinutes.filter((value) => value >= (all[index - 1]?.max ?? 0) && value < bucket.max).length })),
    },
    daily,
    output: {
      projectsStarted: started,
      projectsExported: exported,
      projectsStale: stale,
      completion: started ? clamp((exported / started) * 100) : null,
      avgDaysToExport: (() => {
        const done = projects.filter((row) => row.avgDaysToExport !== null);
        return done.length ? +(done.reduce((sum, row) => sum + row.avgDaysToExport!, 0) / done.length).toFixed(1) : null;
      })(),
      byKind: projects.map((row) => ({ label: row.kind === 'MUSIC_VIDEO' ? 'Music videos' : row.kind === 'AI_VIDEO' ? 'Films' : row.kind === 'COMMERCIAL' ? 'Ads' : row.kind, value: row.total })),
      takes: { ready, failed, canceled, picked, avgScore: readyScore !== null ? +readyScore.toFixed(1) : null },
      successRate: ready + failed ? clamp((ready / (ready + failed)) * 100) : null,
      requests,
      errorRate: requests ? +((sessionErrors / requests) * 100).toFixed(2) : 0,
      tickets: tickets[0]?.count ?? 0,
    },
    devices: [...devices].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    browsers: [...browsers].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    signals,
    lifecycle: { lastSeen: lastSeen?.toISOString() ?? null, recencyDays, segment, churnRisk: clamp(risk), reasons },
  };
}
export type UserMetrics = Awaited<ReturnType<typeof userMetrics>>;
