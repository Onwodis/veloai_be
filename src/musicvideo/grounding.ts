/**
 * Grounding: the director's storyboard plan checked against the project before anything is written
 * from it, so nothing in it is made up.
 *
 *   checks   every beat starts inside the song, in order; its cast (C indexes) exists; its lookbook
 *            sequence exists; the lyric lines it cites (L numbers from the song map) exist and are
 *            sung inside its time; a PERFORMANCE beat (lip sync) has singing under it
 *   fixes    what can be fixed for certain is fixed here: unknown cast dropped, times clamped, the
 *            cited lines replaced by the lines really sung in the beat's time, and its lyric cue
 *            replaced by those real words (the scene writers only ever see words that are sung)
 *   issues   each problem as one plain sentence naming the beat: handed back to the model once as
 *            <fix> so it repairs the plan itself (director.ts storyboard), and counted to keep the
 *            better of the two plans
 *
 * Pure: no database, no model. Times are seconds into the video.
 */

export interface GroundLine {
  start: number;
  end: number;
  text: string;
}

export interface GroundBeat {
  startSec: number;
  title: string;
  lyricCue: string;
  mode?: string | null | undefined;
  sequence: string;
  characterIndexes: number[];
  /** The L numbers of the lyric lines sung under it (from the song map). */
  lines?: number[] | undefined;
}

export interface GroundInput {
  /** The video's length (null: unknown, times are only checked for order). */
  songSeconds: number | null;
  /** The song's lines, numbered as in the song map (L0, L1…). */
  lines?: readonly GroundLine[] | undefined;
  /** How many cast members there are (C0 … C{n-1}). */
  castCount: number;
  /** The lookbook's sequence names. */
  sequences: readonly string[];
}

/** Seconds of singing needed under a lip-synced beat (as lockToSong). */
const SUNG_ENOUGH = 0.8;
/** A cited line may sit this far outside its beat (a line that starts just before the cut). */
const SLACK = 1;

const fmt = (seconds: number): string => `${seconds.toFixed(1)} s`;
const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The lines sung in [start, end) with how long each is sung there. */
function sungIn(lines: readonly GroundLine[], start: number, end: number): { index: number; seconds: number }[] {
  const found: { index: number; seconds: number }[] = [];
  lines.forEach((line, index) => {
    if (!line.text.trim() || line.end <= start + 0.15 || line.start >= end - 0.15) return;
    found.push({ index, seconds: Math.max(0, Math.min(line.end, end) - Math.max(line.start, start)) });
  });
  return found;
}

/**
 * The plan's beats, checked and fixed (a new array of new beats, in time order), and the problems
 * found, one sentence each. The beats' own fields are kept except the fixes described above.
 */
export function groundBeats<T extends GroundBeat>(beats: readonly T[], input: GroundInput): { beats: T[]; issues: string[] } {
  const issues: string[] = [];
  const total = input.songSeconds && input.songSeconds > 0 ? input.songSeconds : null;
  const sorted = [...beats].map((beat) => ({ ...beat, characterIndexes: [...beat.characterIndexes] })).sort((a, b) => a.startSec - b.startSec);
  const lines = input.lines ?? [];
  const hasWords = lines.some((line) => line.text.trim());

  sorted.forEach((beat, index) => {
    const name = `B${index} ("${beat.title}")`;
    // Time: inside the song.
    if (beat.startSec < 0 || (total !== null && beat.startSec >= total)) {
      issues.push(`${name} starts at ${fmt(beat.startSec)}, outside the video (0–${total !== null ? fmt(total) : '?'}).`);
      beat.startSec = Math.max(0, total !== null ? Math.min(beat.startSec, total - 1) : beat.startSec);
    }
    if (index > 0 && Math.abs(beat.startSec - sorted[index - 1]!.startSec) < 0.5) issues.push(`${name} starts at the same moment as the beat before it (${fmt(beat.startSec)}): give each beat its own time on the song map.`);

    // Cast: only people who exist.
    const unknown = beat.characterIndexes.filter((value) => !Number.isInteger(value) || value < 0 || value >= input.castCount);
    if (unknown.length) {
      issues.push(`${name} uses ${unknown.map((value) => `C${value}`).join(', ')}, but the cast is ${input.castCount ? `C0–C${input.castCount - 1}` : 'empty'}.`);
      beat.characterIndexes = beat.characterIndexes.filter((value) => !unknown.includes(value));
    }

    // Continuity: a sequence from the lookbook.
    if (input.sequences.length && !input.sequences.some((sequence) => sameName(sequence, beat.sequence) || beat.sequence.toLowerCase().includes(sequence.trim().toLowerCase()))) {
      issues.push(`${name} belongs to sequence "${beat.sequence}", which is not in the lookbook (${input.sequences.map((sequence) => `"${sequence}"`).join(', ')}).`);
    }
  });

  // Words: what is really sung in each beat's time.
  if (hasWords) {
    sorted.forEach((beat, index) => {
      const name = `B${index} ("${beat.title}")`;
      const start = beat.startSec;
      const end = sorted[index + 1]?.startSec ?? total ?? start + 8;
      const sung = sungIn(lines, start, end);
      const seconds = sung.reduce((sum, item) => sum + item.seconds, 0);
      for (const cited of beat.lines ?? []) {
        const line = lines[cited];
        if (!line || !line.text.trim()) issues.push(`${name} cites L${cited}, which is not a line in the song map.`);
        else if (line.end <= start - SLACK || line.start >= end + SLACK) issues.push(`${name} runs ${fmt(start)}–${fmt(end)} but cites L${cited} ("${line.text.trim().slice(0, 60)}"), sung at ${fmt(line.start)}.`);
      }
      if (beat.mode === 'PERFORMANCE' && seconds < SUNG_ENOUGH) issues.push(`${name} is a PERFORMANCE (lip-synced) beat, but nothing is sung between ${fmt(start)} and ${fmt(end)}: make it NARRATIVE or BROLL, or move it onto sung lines.`);
      // Grounded: the real lines and words under it.
      beat.lines = sung.map((item) => item.index);
      beat.lyricCue = sung.length
        ? sung
            .map((item) => lines[item.index]!.text.trim())
            .join(' / ')
            .slice(0, 300)
        : 'instrumental: no words are sung here';
    });
  }
  return { beats: sorted as T[], issues };
}
