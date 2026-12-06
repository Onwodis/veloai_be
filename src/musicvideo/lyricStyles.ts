/**
 * Lyrics on the music video: how the words sung in each scene are drawn over it when the film is
 * mastered (studio/assemble.ts). The video model never draws text (it misspells it); the words are
 * typeset here, timed to the song (each word to the moment it is heard when the words were timed
 * to the singer), and burned in with ffmpeg's libass.
 *
 *   clean       bold white line at the bottom, a soft outline: readable on anything
 *   karaoke     each word fills gold as it is sung
 *   cinematic   an elegant serif in the lower third, fading in and out
 *   bold        big capitals in the middle that pop in on the line: hooks and drops
 *   neon        a glowing coloured line, for night and club scenes
 *   typewriter  the words appear one by one as they are sung, on a dark band
 *   poster      huge condensed capitals in the centre, each word appearing as it is sung
 *   impact      loud Anton capitals that slam in, tilted: hooks and drops
 *   film        wide film-credit capitals (Cinzel) low in the frame, the letters slowly spreading
 *   romance     handwritten script with a soft glow: love songs, slow jams
 *   fill        big capitals that fill with gold word by word as they are sung
 *   auto        the director's choice per scene: karaoke on lip-synced performance, cinematic on
 *               story (narrative), intro and outro, bold on B-roll and dance
 *
 * Pure: no database, no ffmpeg. Times are seconds into the film.
 */

export const LYRIC_STYLES = ['auto', 'clean', 'karaoke', 'cinematic', 'bold', 'neon', 'typewriter', 'poster', 'impact', 'film', 'romance', 'fill'] as const;
export type LyricStyle = (typeof LYRIC_STYLES)[number];
export type DrawnStyle = Exclude<LyricStyle, 'auto'>;

export const isLyricStyle = (value: unknown): value is LyricStyle => typeof value === 'string' && (LYRIC_STYLES as readonly string[]).includes(value);

export interface LyricCue {
  begin: number;
  end: number;
  text: string;
  style: DrawnStyle;
  /** Each word's time in the film, when the words were timed to the singer. */
  words?: { s: number; e: number }[] | null;
}

/** The director's choice for a scene left on "auto". */
export function styleForScene(scene: { kind?: string | null; mode?: string | null; lipSync?: boolean | null }): DrawnStyle {
  if (scene.lipSync || scene.mode === 'PERFORMANCE') return 'karaoke';
  if (scene.kind === 'INTRO' || scene.kind === 'OUTRO' || scene.mode === 'NARRATIVE') return 'cinematic';
  if (scene.mode === 'BROLL') return 'bold';
  return 'clean';
}

/** The style a scene's lyrics are drawn in: its own, else the project's, "auto" resolved. */
export function resolveStyle(sceneStyle: string | null | undefined, projectStyle: string | null | undefined, scene: Parameters<typeof styleForScene>[0]): DrawnStyle {
  const chosen = isLyricStyle(sceneStyle) ? sceneStyle : isLyricStyle(projectStyle) ? projectStyle : 'auto';
  return chosen === 'auto' ? styleForScene(scene) : chosen;
}

/** ASS time: H:MM:SS.cc */
export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360_000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Text safe inside an ASS event (no override blocks, no line breaks). */
const clean = (text: string): string => text.replace(/[{}\\]/g, '').replace(/\s*\n\s*/g, ' ').trim();

/**
 * \k karaoke tags: each word held from when it is sung to when the next one is (centiseconds),
 * with the silence before the first word. Words without timing share the line evenly.
 */
export function karaokeText(cue: Pick<LyricCue, 'begin' | 'end' | 'text' | 'words'>, tag: 'k' | 'kf'): string {
  const parts = clean(cue.text).split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  const span = Math.max(0.2, cue.end - cue.begin);
  const timed = cue.words && cue.words.length === parts.length ? cue.words : null;
  const starts = timed ? timed.map((word) => Math.min(cue.end, Math.max(cue.begin, word.s))) : parts.map((_, index) => cue.begin + (index * span) / parts.length);
  const lead = Math.round((starts[0]! - cue.begin) * 100);
  const pieces = parts.map((word, index) => {
    const until = index + 1 < parts.length ? starts[index + 1]! : timed ? Math.min(cue.end, Math.max(starts[index]! + 0.1, timed[index]!.e)) : cue.end;
    const length = Math.max(1, Math.round((until - starts[index]!) * 100));
    return `{\\${tag}${length}}${word}${index + 1 < parts.length ? ' ' : ''}`;
  });
  return `${lead > 0 ? `{\\k${lead}}` : ''}${pieces.join('')}`;
}

/** The styles, sized for the frame (libass scales from PlayRes). Colours are &HAABBGGRR. */
function styleLines(width: number, height: number): string[] {
  const size = (fraction: number): number => Math.max(14, Math.round(height * fraction));
  const margin = (fraction: number): number => Math.round(height * fraction);
  const side = Math.round(width * 0.06);
  // Name, Font, Size, Primary, Secondary, Outline, Back, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
  return [
    `Style: clean,Arial,${size(1 / 22)},&H00FFFFFF,&H00FFFFFF,&H99000000,&H66000000,-1,0,0,0,100,100,0,0,1,2.2,1,2,${side},${side},${margin(1 / 16)},1`,
    `Style: karaoke,Arial Black,${size(1 / 19)},&H0000D7FF,&H00FFFFFF,&HAA000000,&H66000000,-1,0,0,0,100,100,0,0,1,2.6,1.2,2,${side},${side},${margin(1 / 14)},1`,
    `Style: cinematic,Georgia,${size(1 / 21)},&H00F4F4F4,&H00F4F4F4,&H00000000,&H80000000,0,-1,0,0,100,100,2,0,1,0,2,2,${side},${side},${margin(1 / 9)},1`,
    `Style: bold,Arial Black,${size(1 / 12)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,1,0,1,4.5,2,5,${side},${side},0,1`,
    `Style: neon,Arial,${size(1 / 17)},&H00FFE6FF,&H00FFE6FF,&H00FF2BD9,&H00000000,-1,0,0,0,100,100,1,0,1,3,0,2,${side},${side},${margin(1 / 7)},1`,
    `Style: typewriter,Courier New,${size(1 / 22)},&H00FFFFFF,&HFFFFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,3,10,0,2,${side},${side},${margin(1 / 12)},1`,
    // The bundled fonts (fontsdir): the same faces the browser previews.
    `Style: poster,Bebas Neue,${size(1 / 7.5)},&H00FFFFFF,&HFFFFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,4,0,1,1.6,2.5,5,${side},${side},0,1`,
    `Style: impact,Anton,${size(1 / 9)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,0,0,0,0,100,100,1,0,1,5,3,5,${side},${side},0,1`,
    `Style: film,Cinzel,${size(1 / 24)},&H00E6EEF3,&H00E6EEF3,&H00000000,&H80000000,0,0,0,0,100,100,5,0,1,0,1.6,2,${side},${side},${margin(1 / 9)},1`,
    `Style: romance,Great Vibes,${size(1 / 12)},&H00FFFFFF,&H00FFFFFF,&H00B46BFF,&H00000000,0,0,0,0,100,100,0,0,1,1.6,0,2,${side},${side},${margin(1 / 10)},1`,
    `Style: fill,Bebas Neue,${size(1 / 10)},&H0040C8FF,&H66FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,3,0,1,1.8,2,2,${side},${side},${margin(1 / 11)},1`,
  ];
}

/** One cue as an ASS event in its style. */
function event(cue: LyricCue): string {
  const text = clean(cue.text);
  let body: string;
  switch (cue.style) {
    case 'karaoke':
      body = `{\\fad(120,160)}${karaokeText(cue, 'kf')}`;
      break;
    case 'typewriter':
      body = `{\\fad(0,200)}${karaokeText(cue, 'k')}`;
      break;
    case 'cinematic':
      body = `{\\fad(350,450)}${text}`;
      break;
    case 'bold':
      body = `{\\fad(60,140)\\fscx72\\fscy72\\t(0,160,\\fscx100\\fscy100)}${text.toUpperCase()}`;
      break;
    case 'neon':
      body = `{\\fad(200,260)\\blur2.5\\3a&H20&}${text}`;
      break;
    case 'poster':
      // Unsung words are invisible (SecondaryColour fully transparent): each appears as it is sung.
      body = `{\\fad(60,220)}${karaokeText({ ...cue, text: cue.text.toUpperCase() }, 'k')}`;
      break;
    case 'impact':
      body = `{\\fad(40,130)\\frz-3\\fscx135\\fscy135\\t(0,150,\\fscx100\\fscy100)}${text.toUpperCase()}`;
      break;
    case 'film':
      body = `{\\fad(500,600)\\fsp4\\t(\\fsp9)}${text.toUpperCase()}`;
      break;
    case 'romance':
      body = `{\\fad(420,520)\\blur3\\3a&H30&}${text}`;
      break;
    case 'fill':
      body = `{\\fad(120,180)}${karaokeText({ ...cue, text: cue.text.toUpperCase() }, 'kf')}`;
      break;
    default:
      body = `{\\fad(150,200)}${text}`;
  }
  return `Dialogue: 0,${assTime(cue.begin)},${assTime(Math.max(cue.begin + 0.3, cue.end))},${cue.style},,0,0,0,,${body}`;
}

/** The whole ASS file for the film's lyrics. */
export function lyricsAss(cues: readonly LyricCue[], frame: { width: number; height: number }): string {
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${frame.width}`,
    `PlayResY: ${frame.height}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ...styleLines(frame.width, frame.height),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.filter((cue) => clean(cue.text)).map(event),
    '',
  ].join('\n');
}
