/**
 * A project's title as an exported file should carry it: without the marks the app adds to copies
 * ("Song (copy)", "Song (copy 2)") and versions ("Song · Anime version"). Those are for telling
 * projects apart in the app, not for a song's file name or its embedded title.
 */
export function exportTitle(title: string): string {
  const clean = title
    .replace(/\s*\((?:copy|copie|kopie)(?:\s*\d+)?\)/gi, '')
    .replace(/\s*·\s*[^·]*\bversion\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return clean || title.trim();
}
