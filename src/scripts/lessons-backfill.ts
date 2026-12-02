/**
 * `pnpm lessons:backfill`: teaches the lessons table (studio/lessons.ts) from the flagged reviews
 * already on file, so projects benefit from mistakes made before the learning existed.
 * Idempotent per review: a review already credited (review.lessons set) is skipped, so running it
 * twice never double-counts. Writes only studio_lessons rows and each review's lesson fingerprints.
 */
import { learnFromReview } from '../studio/lessons.js';
import { closeSql, json, sql } from '../studio/sql.js';

try {
  const rows = await sql<{ id: string; projectId: string; lipSync: boolean; shot: string; review: { issues?: { kind: string; severity: string; detail: string }[]; lessons?: string[]; dismissedAt?: string | null } }[]>`
    SELECT t.id, t.project_id, s.lip_sync, s.shot, t.review FROM studio_takes t JOIN studio_scenes s ON s.id = t.scene_id
    WHERE t.review ->> 'verdict' = 'FLAG' AND t.review -> 'lessons' IS NULL AND t.review ->> 'dismissedAt' IS NULL
    ORDER BY t.created_at`;
  let taught = 0;
  for (const row of rows) {
    const lessons = await learnFromReview({ projectId: row.projectId, spec: { lipSync: row.lipSync, shot: row.shot }, issues: row.review.issues ?? [] });
    if (lessons.length) {
      await sql`UPDATE studio_takes SET review = review || ${json({ lessons })} WHERE id = ${row.id}`;
      taught += 1;
    }
  }
  process.stdout.write(`${rows.length} flagged review(s) read, ${taught} taught lessons.\n`);
} finally {
  await closeSql();
}
