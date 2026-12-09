/**
 * A project's metrics (the Metrics page of a music video, and any studio project): what was made,
 * what it cost, how the renders performed, how good the shots were judged, where the storage goes,
 * how far it is, and the time spent on it. One call; every query runs in parallel and is an
 * aggregate over the project's own rows (no per-take round trips).
 *
 *   output       scenes, takes ready / failed / cancelled, seconds of video, the master
 *   consumption  tokens charged (the wallet) and worked (unmetered included), by group and task,
 *                per day and in total; money at what this account paid per token
 *   performance  render time per take, per model and per phase (keyframe, animating, identity,
 *                lip sync), success rate per model
 *   quality      the reviewer's scores (1-10), verdicts and the kinds of issue it found, per scene
 *   storage      bytes per folder and per file type
 *   stage        where the project is, what was done (edits, takes, checkpoints, backups, messages)
 *   time         engaged minutes on this project (analytics/usage.ts), per day
 */
import { workspaceAccess } from '../commercials/companies.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { STAGE_LABEL, STAGES, type Stage } from '../musicvideo/service.js';
import { sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { engagedTime, purchases, tokenSpend } from '../analytics/usage.js';

const num = (value: unknown): number => Number(value ?? 0) || 0;
const DAY = 86_400_000;

interface ProjectRow {
  id: string;
  workspaceId: string;
  title: string;
  kind: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  outputKey: string | null;
  outputDuration: number | null;
  outputSize: string | null;
  finishedAt: Date | null;
}

interface TakeRow {
  status: string;
  createdAt: Date;
  finishedAt: Date | null;
  durationSec: number | null;
  cost: number;
  engine: string | null;
  score: number | null;
  verdict: string | null;
  issues: { kind?: string; severity?: string }[] | null;
  position: number | null;
  picked: boolean;
}

/** "keyframe: fal-ai/x (18 s) · animating: bytedance/y (210 s)" → each phase's model and seconds. */
export function enginePhases(engine: string | null): { phase: string; model: string; seconds: number | null }[] {
  if (!engine) return [];
  const out: { phase: string; model: string; seconds: number | null }[] = [];
  for (const piece of engine.split(' · ')) {
    const match = /^(keyframe|animating|identity|lip ?sync|vocals|upscale):\s*(\S+)(?:[^(]*\((\d+(?:\.\d+)?)\s*s\))?/i.exec(piece.trim());
    if (match) out.push({ phase: match[1]!.toLowerCase().replace(/\s/g, ''), model: match[2]!, seconds: match[3] ? Number(match[3]) : null });
  }
  return out;
}

const MODEL_NOISE = new Set(['fal-ai', 'xai', 'bytedance', 'us', 'eu', 'image-to-video', 'text-to-video', 'reference-to-video', 'edit']);
/** A model id for people: "fal-ai/kling-video/o1/reference-to-video" → "Kling o1", "bytedance/seedance-2.5/…" → "Seedance 2.5". */
export function modelName(model: string): string {
  if (!model.includes('/')) return /^reuse/i.test(model) ? 'Reused (no new render)' : model;
  const [family = '', ...rest] = model.split('/').filter((part) => part && !MODEL_NOISE.has(part));
  const name = family
    .replace(/-video$/, '')
    .replace(/-(\d)/g, ' $1')
    .replace(/-/g, ' ')
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return [name, ...rest].join(' ').trim() || model;
}

const EXTENSION_TYPE: [RegExp, string][] = [
  [/\.(mp4|mov|webm|mkv)$/i, 'Video'],
  [/\.(png|jpe?g|webp|gif|avif)$/i, 'Images'],
  [/\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i, 'Audio'],
  [/\.(json|ass|srt|txt|vtt)$/i, 'Data & subtitles'],
];
const FOLDER_LABEL: Record<string, string> = {
  takes: 'Shots (takes)',
  assets: 'Uploads (song, photos, clips)',
  prologue: 'Cold open',
  final: 'Finished film',
  characters: 'Cast',
  clips: 'Quick clips',
  captures: 'Performance captures',
  'lyric-video': 'Lyric video',
  backups: 'Backups',
  mix: 'Song mix',
};

export async function projectMetrics(auth: AuthContext, workspaceId: string, projectId: string) {
  await workspaceAccess(auth, workspaceId, false);
  const [project] = await sql<ProjectRow[]>`
    SELECT id, workspace_id, title, kind, status, created_at, updated_at, output_key, output_duration, output_size::text AS output_size, finished_at
    FROM studio_projects WHERE id = ${projectId} AND workspace_id = ${workspaceId} AND deleted_at IS NULL`;
  if (!project) throw AppError.notFound('Project');
  const since = project.createdAt;
  const prefix = `workspaces/${workspaceId}/studio/${projectId}/`;

  const [mvRows, takes, scenes, files, edits, counts, spend, money, time] = await Promise.all([
    project.kind === 'MUSIC_VIDEO'
      ? sql<{ stage: Stage; lyricStatus: string | null }[]>`SELECT stage, lyric_video->>'status' AS lyric_status FROM mv_projects WHERE project_id = ${projectId}`
      : Promise.resolve([]),
    sql<TakeRow[]>`
      SELECT t.status, t.created_at, t.finished_at, t.duration_sec, t.cost, t.engine, (t.review->>'score')::int AS score, t.review->>'verdict' AS verdict,
        CASE WHEN jsonb_typeof(t.review->'issues') = 'array' THEN t.review->'issues' END AS issues, s.position, (s.selected_take_id = t.id) AS picked
      FROM studio_takes t LEFT JOIN studio_scenes s ON s.id = t.scene_id WHERE t.project_id = ${projectId}`,
    sql<{ position: number; filmed: boolean; approved: boolean }[]>`
      SELECT position, selected_take_id IS NOT NULL AS filmed, approved_at IS NOT NULL AS approved FROM studio_scenes WHERE project_id = ${projectId} ORDER BY position`,
    sql<{ key: string; bytes: number; createdAt: Date }[]>`SELECT key, bytes::float8 AS bytes, created_at FROM storage_objects WHERE key >= ${prefix} AND key < ${`${prefix}￿`}`,
    sql<{ day: string; count: number }[]>`
      SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS count FROM project_undo
      WHERE project_id = ${projectId} AND label NOT IN ('', 'Opened', 'No changes') GROUP BY 1`,
    // The small counts in one round trip.
    sql<{ checkpoints: number; backups: number; messages: number; captures: number; capturesApproved: number; cast: number }[]>`
      SELECT (SELECT count(*) FROM project_pushes WHERE project_id = ${projectId})::int AS checkpoints,
        (SELECT count(*) FROM project_backups WHERE project_id = ${projectId})::int AS backups,
        (SELECT count(*) FROM mv_messages WHERE project_id = ${projectId})::int AS messages,
        (SELECT count(*) FROM mv_captures WHERE project_id = ${projectId})::int AS captures,
        (SELECT count(*) FROM mv_captures WHERE project_id = ${projectId} AND status = 'APPROVED')::int AS captures_approved,
        (SELECT count(*) FROM mv_characters WHERE project_id = ${projectId})::int AS cast`,
    tokenSpend({ workspaceIds: [workspaceId], projectId, since: new Date(0) }),
    purchases({ workspaceIds: [workspaceId] }),
    engagedTime({ projectId, since: new Date(0) }),
  ]);
  const count = counts[0] ?? { checkpoints: 0, backups: 0, messages: 0, captures: 0, capturesApproved: 0, cast: 0 };

  /* ---- the calendar: from the first day to today (the last 90 days of a long project) */
  const start = Math.max(new Date(since.toISOString().slice(0, 10)).getTime(), Date.now() - 89 * DAY);
  const days = Math.max(1, Math.floor((Date.now() - start) / DAY) + 1);
  const calendar = Array.from({ length: days }, (_, index) => new Date(start + index * DAY).toISOString().slice(0, 10));
  const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

  /* ---- output and performance */
  const ready = takes.filter((take) => take.status === 'READY');
  const failed = takes.filter((take) => take.status === 'FAILED');
  const canceled = takes.filter((take) => take.status === 'CANCELED');
  const renderSeconds = (take: TakeRow): number | null => (take.finishedAt ? (take.finishedAt.getTime() - take.createdAt.getTime()) / 1000 : null);
  const finishedTimes = ready.map(renderSeconds).filter((value): value is number => value !== null && value > 0 && value < 6 * 3600);
  const sorted = [...finishedTimes].sort((a, b) => a - b);
  const quantile = (share: number): number | null => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!) : null);

  const byModel = new Map<string, { model: string; ready: number; failed: number; seconds: number; timed: number }>();
  const byPhase = new Map<string, { total: number; count: number }>();
  for (const take of takes) {
    if (take.status !== 'READY' && take.status !== 'FAILED') continue;
    const phases = enginePhases(take.engine);
    // The video model is what the take is about (identity and keyframe steps support it).
    const main = phases.find((phase) => phase.phase === 'animating');
    const name = main ? modelName(main.model) : 'Not recorded';
    const entry = byModel.get(name) ?? { model: name, ready: 0, failed: 0, seconds: 0, timed: 0 };
    if (take.status === 'READY') entry.ready += 1;
    else entry.failed += 1;
    const spent = renderSeconds(take);
    if (take.status === 'READY' && spent !== null && spent > 0 && spent < 6 * 3600) {
      entry.seconds += spent;
      entry.timed += 1;
    }
    byModel.set(name, entry);
    for (const phase of phases) {
      if (phase.seconds === null) continue;
      const item = byPhase.get(phase.phase) ?? { total: 0, count: 0 };
      item.total += phase.seconds;
      item.count += 1;
      byPhase.set(phase.phase, item);
    }
  }
  const PHASE_LABEL: Record<string, string> = { keyframe: 'First frame', animating: 'Animating', identity: 'Identity lock', lipsync: 'Lip sync', vocals: 'Vocal stem', upscale: 'Upscale' };

  /* ---- quality */
  const scored = ready.filter((take) => take.score !== null && take.score >= 1 && take.score <= 10);
  const issueCount = new Map<string, { count: number; high: number }>();
  for (const take of ready) {
    for (const issue of take.issues ?? []) {
      const kind = String(issue.kind ?? 'OTHER');
      const item = issueCount.get(kind) ?? { count: 0, high: 0 };
      item.count += 1;
      if (issue.severity === 'high') item.high += 1;
      issueCount.set(kind, item);
    }
  }
  const verdicts = new Map<string, number>();
  for (const take of ready) if (take.verdict) verdicts.set(take.verdict, (verdicts.get(take.verdict) ?? 0) + 1);
  const ISSUE_LABEL: Record<string, string> = {
    OFF_STORY: 'Off the story',
    OUT_OF_SCOPE: 'Not what was asked',
    INCONSISTENT: 'Looks inconsistent',
    IDENTITY: 'Face / identity',
    LIP_SYNC: 'Lip sync',
    ARTIFACT: 'Visual glitch',
    MOTION: 'Motion',
    LIGHTING: 'Lighting',
    FRAMING: 'Framing',
    OTHER: 'Other',
  };
  const VERDICT_LABEL: Record<string, string> = { PASS: 'Passed', OK: 'Passed', GOOD: 'Passed', GREAT: 'Passed', FLAG: 'Flagged', FAIL: 'Failed', BAD: 'Failed', RETAKE: 'Retake asked' };

  /* ---- per scene */
  const perScene = new Map<number, { ready: number; failed: number; scores: number[]; picked: number | null }>();
  for (const scene of scenes) perScene.set(scene.position, { ready: 0, failed: 0, scores: [], picked: null });
  for (const take of takes) {
    if (take.position === null) continue;
    const item = perScene.get(take.position) ?? { ready: 0, failed: 0, scores: [], picked: null };
    if (take.status === 'READY') item.ready += 1;
    if (take.status === 'FAILED') item.failed += 1;
    if (take.status === 'READY' && take.score !== null) item.scores.push(take.score);
    if (take.picked && take.score !== null) item.picked = take.score;
    perScene.set(take.position, item);
  }

  /* ---- storage */
  const folders = new Map<string, number>();
  const types = new Map<string, number>();
  const storageDaily = new Map<string, number>();
  let storageBytes = 0;
  for (const file of files) {
    const bytes = num(file.bytes);
    storageBytes += bytes;
    const folder = file.key.slice(prefix.length).split('/')[0] ?? 'other';
    const label = FOLDER_LABEL[folder] ?? folder.replace(/[-_]/g, ' ');
    folders.set(label, (folders.get(label) ?? 0) + bytes);
    const type = EXTENSION_TYPE.find(([pattern]) => pattern.test(file.key))?.[1] ?? 'Other';
    types.set(type, (types.get(type) ?? 0) + bytes);
    const day = dayOf(file.createdAt);
    storageDaily.set(day, (storageDaily.get(day) ?? 0) + bytes);
  }

  /* ---- the daily wall */
  const takesBy = new Map<string, { ready: number; failed: number; seconds: number }>();
  for (const take of takes) {
    const day = dayOf(take.finishedAt ?? take.createdAt);
    const item = takesBy.get(day) ?? { ready: 0, failed: 0, seconds: 0 };
    if (take.status === 'READY') {
      item.ready += 1;
      item.seconds += num(take.durationSec);
    }
    if (take.status === 'FAILED') item.failed += 1;
    takesBy.set(day, item);
  }
  const tokensBy = new Map(spend.daily.map((row) => [row.day, row]));
  const editsBy = new Map(edits.map((row) => [row.day, row.count]));
  const timeBy = new Map(time.daily.map((row) => [row.day, row.seconds]));
  // Storage and tokens that came before the visible window start the running totals.
  let storageRunning = [...storageDaily].filter(([day]) => day < calendar[0]!).reduce((sum, [, bytes]) => sum + bytes, 0);
  let tokensRunning = spend.daily.filter((row) => row.day < calendar[0]!).reduce((sum, row) => sum + row.worked, 0);
  const daily = calendar.map((day) => {
    storageRunning += storageDaily.get(day) ?? 0;
    tokensRunning += tokensBy.get(day)?.worked ?? 0;
    return {
      day,
      ready: takesBy.get(day)?.ready ?? 0,
      failed: takesBy.get(day)?.failed ?? 0,
      videoSeconds: Math.round(takesBy.get(day)?.seconds ?? 0),
      tokens: tokensBy.get(day)?.worked ?? 0,
      tokensTotal: tokensRunning,
      edits: editsBy.get(day) ?? 0,
      minutes: Math.round((timeBy.get(day) ?? 0) / 60),
      storageMb: Math.round(storageRunning / 1024 ** 2),
    };
  });

  /* ---- stage */
  const mv = mvRows[0];
  const at = mv ? STAGES.indexOf(mv.stage) : -1;
  const sceneTotal = scenes.length;
  const filmed = scenes.filter((scene) => scene.filmed).length;
  const approved = scenes.filter((scene) => scene.approved).length;
  const exported = Boolean(project.outputKey);

  return {
    project: {
      id: project.id,
      title: project.title,
      kind: project.kind,
      status: project.status,
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
      ageDays: Math.max(1, Math.ceil((Date.now() - project.createdAt.getTime()) / DAY)),
      exported,
      outputSeconds: project.outputDuration ? Math.round(project.outputDuration) : null,
      outputBytes: project.outputSize ? num(project.outputSize) : null,
      lyricVideo: mv?.lyricStatus ?? null,
    },
    stage: {
      key: mv?.stage ?? null,
      label: mv ? STAGE_LABEL[mv.stage] : null,
      stages: mv ? STAGES.map((key, index) => ({ key, label: STAGE_LABEL[key], state: index < at ? ('done' as const) : index === at ? ('current' as const) : ('todo' as const) })) : [],
      percent: mv ? Math.round(((at + (exported ? 1 : 0.5)) / STAGES.length) * 100) : exported ? 100 : 0,
    },
    totals: {
      scenes: sceneTotal,
      filmed,
      approved,
      cast: count.cast,
      takesReady: ready.length,
      takesFailed: failed.length,
      takesCanceled: canceled.length,
      successRate: ready.length + failed.length ? Math.round((ready.length / (ready.length + failed.length)) * 100) : null,
      /** Shots made per scene that has its pick: how many tries a keeper took. */
      takesPerKeeper: filmed ? +(ready.length / filmed).toFixed(1) : null,
      videoSeconds: Math.round(ready.reduce((sum, take) => sum + num(take.durationSec), 0)),
      renderMedian: quantile(0.5),
      renderP90: quantile(0.9),
      avgScore: scored.length ? +(scored.reduce((sum, take) => sum + take.score!, 0) / scored.length).toFixed(1) : null,
      pickedScore: (() => {
        const picked = ready.filter((take) => take.picked && take.score !== null);
        return picked.length ? +(picked.reduce((sum, take) => sum + take.score!, 0) / picked.length).toFixed(1) : null;
      })(),
      tokensCharged: spend.charged,
      tokensWorked: spend.worked,
      tokensHeld: spend.held,
      /** What the charged tokens cost, at this account's average price (minor units; null before a purchase). */
      money: money.perToken !== null ? Math.round(spend.charged * money.perToken) : null,
      currency: money.currency,
      storageBytes,
      storageFiles: files.length,
      engagedSeconds: time.seconds,
      activeDays: time.activeDays,
      edits: edits.reduce((sum, row) => sum + row.count, 0),
      checkpoints: count.checkpoints,
      backups: count.backups,
      messages: count.messages,
      captures: count.captures,
      capturesApproved: count.capturesApproved,
    },
    daily,
    spend: {
      groups: spend.groups.map((row) => ({ label: row.label, value: row.worked, charged: row.tokens })),
      tasks: spend.tasks.map((row) => ({ label: row.task, value: row.worked, charged: row.tokens, count: row.count })),
    },
    performance: {
      models: [...byModel.values()]
        .map((item) => ({ model: item.model, ready: item.ready, failed: item.failed, avgSeconds: item.timed ? Math.round(item.seconds / item.timed) : null }))
        .sort((a, b) => b.ready + b.failed - (a.ready + a.failed)),
      phases: [...byPhase].map(([phase, item]) => ({ label: PHASE_LABEL[phase] ?? phase, value: Math.round(item.total / item.count), count: item.count })).sort((a, b) => b.value - a.value),
      renderBuckets: [
        { label: '< 2 min', max: 120 },
        { label: '2–5 min', max: 300 },
        { label: '5–10 min', max: 600 },
        { label: '10–20 min', max: 1200 },
        { label: '20–40 min', max: 2400 },
        { label: '40 min +', max: Infinity },
      ].map((bucket, index, all) => ({ label: bucket.label, value: finishedTimes.filter((value) => value >= (all[index - 1]?.max ?? 0) && value < bucket.max).length })),
    },
    quality: {
      scores: Array.from({ length: 10 }, (_, index) => ({ label: String(index + 1), value: scored.filter((take) => take.score === index + 1).length })),
      issues: [...issueCount].map(([kind, item]) => ({ label: ISSUE_LABEL[kind] ?? kind.charAt(0).toUpperCase() + kind.slice(1).replace(/_/g, ' ').toLowerCase(), value: item.count, detail: item.high ? `${item.high} serious` : undefined })).sort((a, b) => b.value - a.value),
      verdicts: [...[...verdicts].reduce((map, [verdict, value]) => map.set(VERDICT_LABEL[verdict] ?? verdict, (map.get(VERDICT_LABEL[verdict] ?? verdict) ?? 0) + value), new Map<string, number>())].map(([label, value]) => ({ label, value })),
      scenes: [...perScene]
        .sort(([a], [b]) => a - b)
        .map(([position, item]) => ({
          label: `Scene ${position + 1}`,
          ready: item.ready,
          failed: item.failed,
          avgScore: item.scores.length ? +(item.scores.reduce((sum, value) => sum + value, 0) / item.scores.length).toFixed(1) : 0,
          pickedScore: item.picked ?? 0,
        })),
    },
    storage: {
      folders: [...folders].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
      types: [...types].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value),
    },
    time: { areas: time.areas, heat: time.heat },
  };
}
export type ProjectMetrics = Awaited<ReturnType<typeof projectMetrics>>;
