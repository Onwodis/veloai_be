/**
 * Self-improvement: the reviewer's findings on generated videos become short, compressed lessons
 * (table studio_lessons, mig 060) that the next prompts carry, so the same mistake is not made again.
 *
 *   learn      after a review flags a take, each real issue is distilled by fixed rules (no AI call,
 *              no cost) into one imperative correction ("the singer faces the camera…"), deduplicated
 *              by a fingerprint: seeing it again only counts it (seen + 1)
 *   promote    a lesson seen in 3+ different projects becomes GLOBAL (one project's quirk never
 *              changes everyone's prompts)
 *   use        video prompts get at most 3 lessons for the shot's family (≈ 360 characters, low
 *              priority: trimmed first when a prompt is long); the director's writing / review prompts
 *              get at most 6
 *   feedback   "Keep it anyway" on a flagged video = a false alarm: its lessons count it, and a
 *              lesson that is mostly false alarms is retired. A fix that then passes review counts
 *              as fixed. The super admin can switch learning off or retire any lesson.
 * Why it cannot loop: lessons are written only by the reviewer, read only by prompt builders, and
 * never start a generation or a review; the counts and caps above keep the context small and stable.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../utils/logger.js';
import { json, sql } from './sql.js';

export type LessonFamily = 'performance' | 'kinetic' | 'story' | 'any';
const KINETIC = new Set(['fpv-dive', 'fpv-flythrough', 'orbit-360', 'whip-pan', 'crash-zoom', 'overhead-spin', 'dolly-zoom', 'push-through', 'speed-ramp']);
/** Projects a lesson must appear in before it applies everywhere. */
const GLOBAL_AFTER = 3;
const VIDEO_PROMPT_LESSONS = 3;
const DIRECTOR_LESSONS = 6;

/* ------------------------------------------------------------------ settings (kill switch) */

const settingsSchema = z.strictObject({ enabled: z.boolean() });
export type LearningSettings = z.infer<typeof settingsSchema>;
let cache: { value: LearningSettings; at: number } | null = null;

export async function getLearningSettings(): Promise<LearningSettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM platform_settings WHERE key = 'learning'`.catch(() => []);
  const parsed = settingsSchema.safeParse({ enabled: true, ...(row?.value as object | undefined) });
  cache = { value: parsed.success ? parsed.data : { enabled: true }, at: Date.now() };
  return cache.value;
}

export async function saveLearningSettings(value: LearningSettings, actorId: string): Promise<LearningSettings> {
  const next = settingsSchema.parse(value);
  await sql`
    INSERT INTO platform_settings (key, value, updated_by_id, updated_at) VALUES ('learning', ${json(next)}, ${actorId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`;
  cache = { value: next, at: Date.now() };
  return next;
}

/* ------------------------------------------------------------------ distilling */

export function familyOf(spec: { lipSync?: boolean | undefined; shot?: string | undefined }): LessonFamily {
  if (spec.lipSync) return 'performance';
  if (spec.shot && KINETIC.has(spec.shot)) return 'kinetic';
  return 'story';
}

/**
 * One review issue → one correction, in plain imperative words (or null: not a generation mistake,
 * e.g. a storyboard re-timing or a frozen file). Fixed rules: the same issue always gives the same
 * lesson, so repeats deduplicate instead of piling up.
 */
export function distill(kind: string, detail: string, family: LessonFamily): { lesson: string; family: LessonFamily } | null {
  const text = detail.toLowerCase();
  const has = (pattern: RegExp): boolean => pattern.test(text);
  switch (kind) {
    case 'LIP_SYNC':
      if (has(/back|profile|turn|away|hidden|cover|side/)) return { lesson: 'Performance shots: the singer faces the camera with the mouth clearly visible for the whole shot; no profile, back or turned-away views.', family: 'performance' };
      if (has(/wide|forced|gap|over|exaggerat|shout/)) return { lesson: 'Soft lines: lips only slightly apart and a relaxed jaw; never a wide-open or forced mouth.', family: 'performance' };
      if (has(/small|far|tiny|distant/)) return { lesson: 'Performance shots: the face large in frame (medium close-up or closer) so every word reads on the lips.', family: 'performance' };
      if (has(/not sing|silent|closed|static/)) return { lesson: 'Performance shots: the singer visibly sings every word, the mouth moving in time with the vocal.', family: 'performance' };
      return { lesson: 'Performance shots: clear, front-facing mouth movement exactly in time with the words.', family: 'performance' };
    case 'OUT_OF_SCOPE':
      if (has(/back|walk|leav|door|wall|away|exit/)) return { lesson: 'People face the camera or the action; nobody turns their back, walks off or leaves frame unless the script says so.', family };
      if (has(/appear|vanish|extra|crowd|stranger|another (man|woman|person)/)) return { lesson: 'Only the people the script names are in frame; nobody appears or disappears mid-shot.', family };
      return { lesson: 'Show exactly what the script asks for: no extra people, props or actions.', family };
    case 'OFF_STORY':
      return { lesson: 'Each shot visibly acts out its own script line and the lyric under it; no generic filler moments.', family };
    case 'WEAK':
      return { lesson: 'Give every shot one clear action and energy that matches its part of the song; never a static, empty frame.', family };
    case 'POOR_QUALITY':
      if (has(/black|frozen|freeze|too short|corrupt/)) return null;
      if (has(/hand|finger/)) return { lesson: 'Keep hands simple, relaxed and away from faces; no complex hand gestures.', family };
      if (has(/warp|smear|morph|melt|distort/)) return { lesson: 'Slow, small head and body turns; nothing fast enough to warp or smear a face.', family };
      if (has(/blur|soft|focus/)) return { lesson: 'Tack-sharp focus on faces; no motion blur on people.', family };
      return { lesson: 'Clean, stable picture: no artefacts, warping or broken anatomy.', family };
    case 'TOO_AI':
      return { lesson: 'Real-life look: natural skin texture and real light sources; nothing glossy, waxy or plastic.', family };
    case 'INCONSISTENT':
      if (has(/outfit|wardrobe|cloth|dress|shirt|hair|jewel|accessor/)) return { lesson: 'Each person keeps the same outfit, hair and accessories in every scene at the same place.', family: 'any' };
      if (has(/place|location|time of day|night|day|set/)) return { lesson: 'Scenes in the same sequence keep the same place, light and time of day.', family: 'any' };
      return { lesson: 'Faces match the cast photos exactly in every frame: bone structure, skin tone and hair.', family: 'any' };
    case 'MISFIT':
      return { lesson: 'Mood, place and wardrobe stay true to the video’s vision and its genre.', family: 'any' };
    case 'TIMING':
      if (has(/moved|slot|freeze|storyboard|end would/)) return null;
      return { lesson: 'Movement and camera ride the beat: energy rises with the song, nothing drifts slowly through fast parts.', family };
    default:
      return null;
  }
}

const fingerprintOf = (kind: string, family: LessonFamily, lesson: string): string => createHash('sha1').update(`${kind}|${family}|${lesson.toLowerCase()}`).digest('hex').slice(0, 40);

/**
 * Learns from one flagged review. Returns the fingerprints it touched (stored on the review, so a
 * "Keep it anyway" or a passing fix can be credited back to exactly these lessons). Never throws.
 */
export async function learnFromReview(input: { projectId: string; spec: { lipSync?: boolean | undefined; shot?: string | undefined }; issues: { kind: string; severity: string; detail: string }[] }): Promise<string[]> {
  try {
    if (!(await getLearningSettings()).enabled) return [];
    const family = familyOf(input.spec);
    const touched: string[] = [];
    for (const issue of input.issues) {
      if (issue.severity === 'low') continue;
      const distilled = distill(issue.kind, issue.detail, family);
      if (!distilled) continue;
      const fingerprint = fingerprintOf(issue.kind, distilled.family, distilled.lesson);
      if (touched.includes(fingerprint)) continue;
      touched.push(fingerprint);
      await sql`
        INSERT INTO studio_lessons (scope, project_id, kind, family, fingerprint, lesson)
        VALUES ('PROJECT', ${input.projectId}, ${issue.kind}, ${distilled.family}, ${fingerprint}, ${distilled.lesson})
        ON CONFLICT (project_id, fingerprint) WHERE scope = 'PROJECT'
        DO UPDATE SET seen = studio_lessons.seen + 1, last_seen_at = now()`;
      // Seen in enough different projects: it applies everywhere.
      const [{ projects } = { projects: 0 }] = await sql<{ projects: number }[]>`
        SELECT count(DISTINCT project_id)::int AS projects FROM studio_lessons WHERE scope = 'PROJECT' AND fingerprint = ${fingerprint} AND retired_at IS NULL`;
      if (projects >= GLOBAL_AFTER) {
        await sql`
          INSERT INTO studio_lessons (scope, project_id, kind, family, fingerprint, lesson, projects)
          VALUES ('GLOBAL', NULL, ${issue.kind}, ${distilled.family}, ${fingerprint}, ${distilled.lesson}, ${projects})
          ON CONFLICT (fingerprint) WHERE scope = 'GLOBAL'
          DO UPDATE SET projects = EXCLUDED.projects, seen = studio_lessons.seen + 1, last_seen_at = now()`;
      }
    }
    return touched;
  } catch (error) {
    logger.warn({ err: error, projectId: input.projectId }, 'lessons: learning failed (ignored)');
    return [];
  }
}

/** "Keep it anyway": the flag was a false alarm for these lessons; mostly-false lessons retire. */
export async function creditDismissal(projectId: string, fingerprints: string[]): Promise<void> {
  if (!fingerprints.length) return;
  await sql`
    UPDATE studio_lessons SET dismissed = dismissed + 1,
      retired_at = CASE WHEN dismissed + 1 >= 2 AND (dismissed + 1) * 2 >= seen THEN now() ELSE retired_at END
    WHERE fingerprint = ANY(${fingerprints}::text[]) AND (project_id = ${projectId} OR scope = 'GLOBAL') AND retired_at IS NULL`.catch((error: unknown) =>
    logger.warn({ err: error }, 'lessons: dismissal not counted'),
  );
}

/** A fix whose new video passed review: the lessons it acted on worked. */
export async function creditFix(projectId: string, fingerprints: string[]): Promise<void> {
  if (!fingerprints.length) return;
  await sql`UPDATE studio_lessons SET fixed = fixed + 1 WHERE fingerprint = ANY(${fingerprints}::text[]) AND (project_id = ${projectId} OR scope = 'GLOBAL')`.catch(() => undefined);
}

/* ------------------------------------------------------------------ using them */

interface LessonRow {
  scope: 'PROJECT' | 'GLOBAL';
  kind: string;
  family: LessonFamily;
  fingerprint: string;
  lesson: string;
  seen: number;
  projects: number;
  dismissed: number;
  fixed: number;
  lastSeenAt: Date;
}

/** The project's live lessons (its own + global), strongest first. */
async function active(projectId: string): Promise<LessonRow[]> {
  if (!(await getLearningSettings()).enabled) return [];
  const rows = await sql<LessonRow[]>`
    SELECT scope, kind, family, fingerprint, lesson, seen, projects, dismissed, fixed, last_seen_at FROM studio_lessons
    WHERE retired_at IS NULL AND (project_id = ${projectId} OR scope = 'GLOBAL')`.catch(() => [] as LessonRow[]);
  const now = Date.now();
  const score = (row: LessonRow): number => {
    const ageDays = (now - row.lastSeenAt.getTime()) / 86_400_000;
    return row.seen + (row.scope === 'GLOBAL' ? row.projects * 0.5 : 1) - row.dismissed * 2 - Math.min(3, ageDays / 15);
  };
  // One line per fingerprint (a project lesson and its global twin are the same lesson).
  const best = new Map<string, LessonRow & { score: number }>();
  for (const row of rows) {
    const scored = { ...row, score: score(row) };
    const current = best.get(row.fingerprint);
    if (!current || scored.score > current.score) best.set(row.fingerprint, scored);
  }
  return [...best.values()].filter((row) => row.score > 0).sort((a, b) => b.score - a.score);
}

/** For a video prompt: at most 3 short corrections for this kind of shot. */
export async function lessonsForShot(projectId: string, spec: { lipSync?: boolean | undefined; shot?: string | undefined }): Promise<string[]> {
  const family = familyOf(spec);
  return (await active(projectId))
    .filter((row) => row.family === family || row.family === 'any' || (family === 'kinetic' && row.family === 'story'))
    .slice(0, VIDEO_PROMPT_LESSONS)
    .map((row) => row.lesson);
}

/** For the director's writing and review prompts: at most 6, with how often each happened. */
export async function lessonsForDirector(projectId: string): Promise<string[]> {
  return (await active(projectId)).slice(0, DIRECTOR_LESSONS).map((row) => (row.seen > 1 ? `${row.lesson} (happened ${row.seen}×)` : row.lesson));
}

/* ------------------------------------------------------------------ super admin */

export async function lessonsOverview() {
  const rows = await sql<(LessonRow & { id: string; projectId: string | null; retiredAt: Date | null; title: string | null })[]>`
    SELECT l.id, l.scope, l.project_id, l.kind, l.family, l.fingerprint, l.lesson, l.seen, l.projects, l.dismissed, l.fixed, l.last_seen_at, l.retired_at, p.title
    FROM studio_lessons l LEFT JOIN studio_projects p ON p.id = l.project_id
    ORDER BY (l.retired_at IS NULL) DESC, (l.scope = 'GLOBAL') DESC, l.seen DESC, l.last_seen_at DESC LIMIT 200`;
  return {
    settings: await getLearningSettings(),
    lessons: rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      project: row.title,
      kind: row.kind,
      family: row.family,
      lesson: row.lesson,
      seen: row.seen,
      projects: row.projects,
      dismissed: row.dismissed,
      fixed: row.fixed,
      lastSeenAt: row.lastSeenAt.toISOString(),
      retired: Boolean(row.retiredAt),
    })),
  };
}

export async function setLessonRetired(id: string, retired: boolean) {
  await sql`UPDATE studio_lessons SET retired_at = ${retired ? new Date() : null} WHERE id = ${id}`;
  return lessonsOverview();
}
