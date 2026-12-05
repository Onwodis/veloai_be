/**
 * The message a push or a backup carries when nobody typed one (every automatic push and backup):
 * the last thing done on the project and when, e.g. "2 scenes rewritten (+3 more edits) · Fri 5 Dec, 14:32".
 *
 * The clue is the project's own edit history (project_undo labels, written as each edit lands): the
 * newest edit since the previous push / backup, with how many more came before it. Without one, the
 * caller's fallback (the push's change summary, the backup's new work) says what changed.
 */
import { sql } from '../studio/sql.js';

/** "Fri 5 Dec, 14:32" in the person's own time zone (UTC, said so, when it isn't known). */
export function whenLabel(at: Date, timeZone?: string | null): string {
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(at);
    } catch {
      // An unknown zone name: UTC below.
    }
  }
  return `${new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(at)} UTC`;
}

const capital = (text: string): string => (text ? text[0]!.toUpperCase() + text.slice(1) : text);

export async function actionMessage(projectId: string, options: { since?: Date | null; fallback?: string | null; timeZone?: string | null; at?: Date } = {}): Promise<string> {
  const since = options.since ?? new Date(0);
  const edits = await sql<{ label: string }[]>`
    SELECT label FROM project_undo
    WHERE project_id = ${projectId} AND undone = false AND label <> '' AND label <> 'Opened' AND label <> 'No changes' AND created_at > ${since}
    ORDER BY id DESC LIMIT 50`;
  const last = edits[0]?.label.trim();
  const what = last ? `${capital(last)}${edits.length > 1 ? ` (+${edits.length - 1} more edit${edits.length === 2 ? '' : 's'})` : ''}` : capital(options.fallback?.trim() || 'Saved the project');
  return `${what} · ${whenLabel(options.at ?? new Date(), options.timeZone)}`.slice(0, 300);
}
