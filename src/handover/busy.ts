/**
 * What is running on a project right now. Copying, transferring or cleaning a project while the
 * engine writes to it could copy (or delete) half a file, so those wait until this is empty.
 */
import { ACTIVE_TAKE } from '../studio/types.js';
import { sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';

export async function busyReasons(projectId: string): Promise<string[]> {
  const [row] = await sql<{
    assembling: boolean;
    takes: number;
    story: string | null;
    lyrics: string | null;
    god: string | null;
    photos: number;
    clips: number;
    remix: number;
    prologue: number;
  }[]>`
    SELECT p.status = 'ASSEMBLING' AS assembling,
      (SELECT count(*)::int FROM studio_takes t WHERE t.project_id = p.id AND t.status IN ${sql(ACTIVE_TAKE as string[])}) AS takes,
      m.story_job ->> 'status' AS story, m.lyrics_job ->> 'status' AS lyrics, m.god_mode ->> 'status' AS god,
      (SELECT count(*)::int FROM mv_character_photos c WHERE c.project_id = p.id AND c.status IN ('QUEUED', 'RUNNING')) AS photos,
      (SELECT count(*)::int FROM mv_clips c WHERE c.project_id = p.id AND c.status IN ('QUEUED', 'RENDERING')) AS clips,
      (SELECT count(*)::int FROM mv_remixes r WHERE r.project_id = p.id AND r.status = 'RUNNING') AS remix,
      (SELECT count(*)::int FROM mv_prologues o WHERE o.project_id = p.id AND o.status = 'FILMING') AS prologue
    FROM studio_projects p LEFT JOIN mv_projects m ON m.project_id = p.id WHERE p.id = ${projectId}`;
  if (!row) return [];
  return [
    row.assembling && 'the master is being cut',
    row.takes > 0 && `${row.takes} video${row.takes === 1 ? ' is' : 's are'} being generated`,
    (row.story === 'RUNNING' || row.story === 'WAITING_LYRICS') && 'the scenes are being written',
    row.lyrics === 'RUNNING' && 'the lyrics are being transcribed',
    row.god === 'RUNNING' && 'Auto Director is running',
    row.photos > 0 && 'a character photo shoot is running',
    row.clips > 0 && 'a quick clip is rendering',
    row.remix > 0 && 'a remix is running',
    row.prologue > 0 && 'the cold open is being filmed',
  ].filter((reason): reason is string => Boolean(reason));
}

/** Refuses with what is running, in plain words. */
export async function assertIdle(projectId: string, action: string): Promise<void> {
  const reasons = await busyReasons(projectId);
  if (reasons.length) throw AppError.conflict(`Wait until nothing is running to ${action}: ${reasons.join(', ')}. Stop it or let it finish, then try again.`);
}
