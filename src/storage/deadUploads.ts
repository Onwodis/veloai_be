/**
 * Dead pending files (daily job).
 *
 * A studio_assets row starts PENDING: an upload waiting for its file, or a generated picture / mix
 * waiting for its render. Uploads abandoned mid-way and renders that crashed leave rows that stay
 * PENDING for ever (41 of them by 2026-12-05): never shown, never counted, but read by every asset
 * query. Rows PENDING for more than two days whose file is not in storage (no key, or no object
 * under the key) can never become READY and are deleted. A row whose object DID arrive is left
 * alone (the confirm may still come, and deleting would lose a real file).
 */
import { headObject } from '../services/storage.service.js';
import { sql } from '../studio/sql.js';
import { logger } from '../utils/logger.js';

const BATCH = 200;

export async function sweepDeadUploads(): Promise<string> {
  const rows = await sql<{ id: string; key: string }[]>`
    SELECT id, key FROM studio_assets WHERE status = 'PENDING' AND created_at < now() - interval '2 days' ORDER BY created_at LIMIT ${BATCH}`;
  const dead: string[] = [];
  let kept = 0;
  for (const row of rows) {
    if (!row.key) {
      dead.push(row.id);
      continue;
    }
    try {
      if (await headObject(row.key)) kept += 1;
      else dead.push(row.id);
    } catch (error) {
      // Storage unreachable: decide nothing about this row today.
      logger.warn({ err: error, key: row.key }, 'dead upload check failed');
      kept += 1;
    }
  }
  if (dead.length) await sql`DELETE FROM studio_assets WHERE id = ANY(${dead}::uuid[]) AND status = 'PENDING'`;
  return `${dead.length} dead pending file row(s) deleted${kept ? `, ${kept} kept (file present)` : ''}`;
}
