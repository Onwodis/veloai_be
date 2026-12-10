/**
 * Lyrics on the music video: how the words sung in each scene are drawn over it when the film is
 * mastered (studio/assemble.ts). The video model never draws text (it misspells it); the words are
 * typeset here, timed to the song (each word to the moment it is heard when the words were timed
 * to the singer), and burned in with ffmpeg's libass.
 *
 *   look      everything about how the words look and move (LyricLook): font, size, bold, italic,
 *             capitals, letter spacing, text colour, accent (sung words, glow), outline, shadow,
 *             glow, a band behind the words, where they sit, alignment, tilt, how the words
 *             follow the singing (whole line / karaoke fill / light up / appear as sung), and how a
 *             line comes in and goes out. One look for the whole video (mv_projects.lyric_look),
 *             and any scene can have its own (studio_scenes.lyric_look, migration 074).
 *   presets   ready-made looks (clean, karaoke, cinematic, bold, neon, typewriter, poster,
 *             impact, film, romance, fill), the starting points the artist then tweaks
 *   director  with nothing chosen, the director picks ONE look for the whole video from the
 *             lyrics video (its font, capitals, glow, palette and lyric style) when there is one,
 *             else from the song's genre and mood: always readable over real footage.
 *
 * Pure: no database, no ffmpeg. Times are seconds into the film.
 * KEEP IN SYNC with fe/src/utils/lyricLook.ts (ids, presets, the director's pick, the preview).
 */
import { z } from 'zod';
import { assColor, FONT_IDS, FONTS, type FontId } from '../media/textfx.js';

export const LYRIC_STYLES = ['auto', 'clean', 'karaoke', 'cinematic', 'bold', 'neon', 'typewriter', 'poster', 'impact', 'film', 'romance', 'fill'] as const;
export type LyricStyle = (typeof LYRIC_STYLES)[number];
export type DrawnStyle = Exclude<LyricStyle, 'auto'>;
const DRAWN = LYRIC_STYLES.filter((style): style is DrawnStyle => style !== 'auto') as [DrawnStyle, ...DrawnStyle[]];

export const isLyricStyle = (value: unknown): value is LyricStyle => typeof value === 'string' && (LYRIC_STYLES as readonly string[]).includes(value);

/* ------------------------------------------------------------------ the look */

/** How the words follow the singing. */
export const LYRIC_SYNC = ['line', 'karaoke', 'light', 'reveal'] as const;
/** How a line comes in (no moves that need a fixed point: libass keeps stacking lines itself). */
export const LYRIC_IN = ['none', 'fade', 'glow', 'zoom-in', 'zoom-out', 'pop', 'blur'] as const;
export const LYRIC_OUT = ['none', 'fade', 'blur', 'zoom-in', 'zoom-out'] as const;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, { error: 'Use a colour like #FFD166' });

export const lyricLookSchema = z.strictObject({
  /** The preset it started from (its name on the cards). */
  preset: z.enum(DRAWN),
  font: z.enum(FONT_IDS),
  /** 1 = a title line (a twelfth of the frame's short side); lyrics sit around 0.5. */
  size: z.number().min(0.25).max(1.8),
  bold: z.boolean(),
  italic: z.boolean(),
  uppercase: z.boolean(),
  /** Extra space between letters (pixels at 1080p). */
  spacing: z.number().min(-4).max(30),
  color: hex,
  /** Sung words (karaoke / light up), the glow and the neon tube. */
  accent: hex,
  outlineColor: hex,
  glow: z.number().min(0).max(1),
  outline: z.number().min(0).max(8),
  shadow: z.number().min(0).max(8),
  /** A dark band behind the words (0 = none, 1 = solid). */
  band: z.number().min(0).max(1),
  position: z.enum(['top', 'middle', 'lower-third', 'bottom']),
  align: z.enum(['left', 'center', 'right']),
  /** Degrees (impact-style lines lean). */
  tilt: z.number().min(-12).max(12),
  sync: z.enum(LYRIC_SYNC),
  in: z.enum(LYRIC_IN),
  out: z.enum(LYRIC_OUT),
  inSec: z.number().min(0.05).max(1.5),
  outSec: z.number().min(0.05).max(1.5),
});
export type LyricLook = z.infer<typeof lyricLookSchema>;

export const parseLook = (value: unknown): LyricLook | null => {
  const parsed = lyricLookSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const base: LyricLook = {
  preset: 'clean',
  font: 'montserrat',
  size: 0.6,
  bold: true,
  italic: false,
  uppercase: false,
  spacing: 0,
  color: '#FFFFFF',
  accent: '#FFD166',
  outlineColor: '#000000',
  glow: 0,
  outline: 2,
  shadow: 1.5,
  band: 0,
  position: 'bottom',
  align: 'center',
  tilt: 0,
  // Words follow the vocal live (karaoke fill) by default; 'line' / 'reveal' in the designer.
  sync: 'karaoke',
  in: 'fade',
  out: 'fade',
  inSec: 0.15,
  outSec: 0.2,
};

/** The presets: the same looks the style picker previews. */
export const PRESET_LOOKS: Record<DrawnStyle, LyricLook> = {
  clean: base,
  karaoke: { ...base, preset: 'karaoke', size: 0.6, accent: '#FFD700', outline: 2.6, sync: 'karaoke', inSec: 0.12, outSec: 0.16 },
  cinematic: { ...base, preset: 'cinematic', font: 'playfair', bold: true, italic: true, size: 0.6, spacing: 1.5, color: '#F8F5EF', accent: '#F5E6C8', outline: 1.2, shadow: 2.4, position: 'lower-third', inSec: 0.35, outSec: 0.45 },
  bold: { ...base, preset: 'bold', size: 1, uppercase: true, spacing: 1, outline: 4.5, shadow: 2, position: 'middle', in: 'pop', inSec: 0.16, outSec: 0.14 },
  neon: { ...base, preset: 'neon', font: 'righteous', bold: false, size: 0.65, spacing: 1, color: '#FFE6FF', accent: '#D92BFF', glow: 0.8, outline: 2, shadow: 0, position: 'lower-third', in: 'glow', inSec: 0.2, outSec: 0.26 },
  typewriter: { ...base, preset: 'typewriter', font: 'spacemono', bold: false, size: 0.5, outline: 0, shadow: 0, band: 0.6, sync: 'reveal', in: 'none', outSec: 0.2 },
  poster: { ...base, preset: 'poster', font: 'bebas', bold: false, size: 1.4, uppercase: true, spacing: 4, outline: 1.6, shadow: 2.5, position: 'middle', sync: 'reveal', in: 'none', outSec: 0.22 },
  impact: { ...base, preset: 'impact', font: 'anton', bold: false, size: 1.2, uppercase: true, spacing: 1, outline: 5, shadow: 3, position: 'middle', tilt: -3, in: 'zoom-out', inSec: 0.15, outSec: 0.13 },
  film: { ...base, preset: 'film', font: 'cinzel', bold: true, size: 0.5, uppercase: true, spacing: 5, color: '#F3EEE6', outline: 1, shadow: 2.2, position: 'lower-third', inSec: 0.5, outSec: 0.6 },
  romance: { ...base, preset: 'romance', font: 'greatvibes', bold: false, size: 0.95, color: '#FFFFFF', accent: '#FF6BB4', glow: 0.55, outline: 1.6, shadow: 0, position: 'lower-third', in: 'blur', out: 'blur', inSec: 0.42, outSec: 0.52 },
  fill: { ...base, preset: 'fill', font: 'bebas', bold: false, size: 1, uppercase: true, spacing: 3, color: '#FFFFFF', accent: '#FFC840', outline: 1.8, shadow: 2, position: 'lower-third', sync: 'karaoke', inSec: 0.12, outSec: 0.18 },
};
export const presetLook = (style: DrawnStyle): LyricLook => ({ ...PRESET_LOOKS[style] });

/** The old per-scene "auto" (before the director picked one look for the whole video). */
export function styleForScene(scene: { kind?: string | null; mode?: string | null; lipSync?: boolean | null }): DrawnStyle {
  if (scene.lipSync || scene.mode === 'PERFORMANCE') return 'karaoke';
  if (scene.kind === 'INTRO' || scene.kind === 'OUTRO' || scene.mode === 'NARRATIVE') return 'cinematic';
  if (scene.mode === 'BROLL') return 'bold';
  return 'clean';
}

/* ------------------------------------------------------------------ the director's pick */

/** The lyrics video's look (mv_projects.lyric_video.plan), the parts a music video can use. */
export interface LyricVideoLook {
  font?: string | null;
  uppercase?: boolean | null;
  glow?: number | null;
  position?: string | null;
  textSize?: number | null;
  palette?: string | null;
  style?: string | null;
}

/** The lyrics video's palettes: their text and accent colours (fe/…/lyricvideo/catalog.ts PALETTES). */
const PALETTE_COLOURS: Record<string, { text: string; accent: string }> = {
  sunset: { text: '#FFF6EA', accent: '#FFD27A' },
  neon: { text: '#FFFFFF', accent: '#00E5FF' },
  ocean: { text: '#EFFCFF', accent: '#8AF7FF' },
  gold: { text: '#FFF8E6', accent: '#FFD56B' },
  royal: { text: '#F5F1FF', accent: '#FFCC66' },
  fire: { text: '#FFF3E0', accent: '#FFCF4D' },
  forest: { text: '#EFFFF6', accent: '#A7FF5C' },
  ice: { text: '#FFFFFF', accent: '#9FD8FF' },
  pastel: { text: '#FFFAFD', accent: '#FFD6EC' },
  mono: { text: '#FFFFFF', accent: '#FFFFFF' },
};
/** The lyrics video's fonts → the bundled ones. */
const VIDEO_FONTS: Record<string, FontId> = { display: 'playfair', sans: 'montserrat', impact: 'anton', serif: 'playfair', mono: 'spacemono' };
/** The lyrics video's lyric styles → the closest preset here. */
const VIDEO_STYLES: Record<string, DrawnStyle> = {
  glow: 'karaoke',
  karaoke: 'karaoke',
  pop: 'karaoke',
  kinetic: 'impact',
  neon: 'neon',
  wave: 'karaoke',
  typewriter: 'typewriter',
  cinema: 'film',
  focus: 'cinematic',
  slide: 'karaoke',
};

const has = (text: string, words: readonly string[]): boolean => words.some((word) => text.includes(word));

/** Keeps any look readable over real footage: a little outline or shadow, never tiny or huge. */
export function readable(look: LyricLook): LyricLook {
  const out = { ...look };
  if (out.band < 0.25 && out.outline < 1 && out.shadow < 1.2 && out.glow < 0.3) out.shadow = 1.6;
  out.size = Math.min(1.6, Math.max(0.36, out.size));
  return out;
}

/**
 * The director's look for the whole video: the lyrics video's when there is one (so the two
 * match), else chosen for the song's genre and mood. Sing-along on lip-synced singing is in the
 * sync (karaoke fill), the same on every scene so the video reads as one piece.
 */
export function directorLook(song: { genre?: string | null; mood?: string | null; vision?: string | null }, video?: LyricVideoLook | null): LyricLook {
  if (video && (video.font || video.style || video.palette)) {
    const preset = VIDEO_STYLES[video.style ?? ''] ?? 'karaoke';
    const look = presetLook(preset);
    const font = video.font ? ((FONT_IDS as readonly string[]).includes(video.font) ? (video.font as FontId) : VIDEO_FONTS[video.font]) : undefined;
    const colours = video.palette ? PALETTE_COLOURS[video.palette] : undefined;
    return readable({
      ...look,
      ...(font ? { font, bold: font === 'montserrat' || font === 'inter' || font === 'poppins' || font === 'oswald' } : {}),
      ...(typeof video.uppercase === 'boolean' ? { uppercase: video.uppercase } : {}),
      ...(colours ? { color: colours.text, accent: colours.accent } : {}),
      ...(typeof video.glow === 'number' && video.glow > 0.2 ? { glow: Math.min(1, video.glow / 2) } : {}),
      // A lyrics video fills the frame with words; over footage they sit low, at most mid-size.
      position: video.position === 'upper' ? 'top' : video.position === 'center' && preset === 'impact' ? 'middle' : 'lower-third',
      size: +(look.size * Math.min(1.15, Math.max(0.85, video.textSize ?? 1))).toFixed(2),
    });
  }
  const text = `${song.genre ?? ''} ${song.mood ?? ''} ${song.vision ?? ''}`.toLowerCase();
  let look: LyricLook;
  if (has(text, ['drill', 'trap', 'hip hop', 'hip-hop', 'hiphop', 'rap', 'grime'])) look = { ...presetLook('fill'), font: 'anton', size: 0.85, accent: '#FFFFFF', color: '#B8B8B8', position: 'lower-third' };
  else if (has(text, ['edm', 'house', 'techno', 'electro', 'club', 'rave', 'synth', 'night'])) look = presetLook('neon');
  // Dance-led songs sing along even when they are love songs.
  else if (has(text, ['afro', 'amapiano', 'dancehall', 'highlife', 'reggaeton', 'pop', 'dance', 'party', 'street'])) look = presetLook('karaoke');
  else if (has(text, ['gospel', 'worship', 'ballad', 'acoustic', 'soul', 'classical', 'cinematic', 'orchestral'])) look = { ...presetLook('cinematic'), sync: 'karaoke', accent: '#F5E6C8' };
  else if (has(text, ['love', 'romance', 'romantic', 'r&b', 'rnb', 'slow jam', 'wedding'])) look = { ...presetLook('cinematic'), sync: 'karaoke', accent: '#FFB3D1' };
  else if (has(text, ['rock', 'punk', 'metal', 'grunge'])) look = { ...presetLook('fill'), accent: '#FF3D3D' };
  else look = presetLook('karaoke'); // afrobeats, amapiano, pop, dancehall, highlife and the rest: a bold sing-along
  if (has(text, ['sad', 'melanchol', 'dark', 'pain', 'lonely', 'heartbreak', 'cold'])) look = { ...look, accent: '#9FD8FF' };
  else if (has(text, ['luxury', 'gold', 'royal', 'glam', 'rich', 'money'])) look = { ...look, accent: '#F2C14E' };
  return readable(look);
}

/** The video's look: its own (chosen or tweaked), a preset, or the director's. */
export function projectLook(mv: { lyricLook?: unknown; lyricStyle?: string | null }, director: LyricLook): LyricLook {
  const own = parseLook(mv.lyricLook);
  if (own) return own;
  return isLyricStyle(mv.lyricStyle) && mv.lyricStyle !== 'auto' ? presetLook(mv.lyricStyle) : director;
}

/** A scene's look: its own, its preset ("auto" = the director's), else the video's. */
export function sceneLook(scene: { lyricLook?: unknown; lyricStyle?: string | null }, video: LyricLook, director: LyricLook): LyricLook {
  const own = parseLook(scene.lyricLook);
  if (own) return own;
  if (isLyricStyle(scene.lyricStyle)) return scene.lyricStyle === 'auto' ? director : presetLook(scene.lyricStyle);
  return video;
}

/* ------------------------------------------------------------------ ASS */

/** Where the artist dragged the lyrics on the picture: the line's centre, fractions of the frame (migration 075). */
export const lyricPlaceSchema = z.strictObject({ x: z.number().min(0.03).max(0.97), y: z.number().min(0.03).max(0.97) });
export type LyricPlace = z.infer<typeof lyricPlaceSchema>;
export const parsePlace = (value: unknown): LyricPlace | null => {
  const parsed = lyricPlaceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export interface LyricCue {
  begin: number;
  end: number;
  /** Dragged into place on the picture (wins over the look's position). */
  place?: LyricPlace | null;
  /** One line, or a card's rows (\n between them). */
  text: string;
  look: LyricLook;
  /** Each word's time in the film, when the words were timed to the singer (in reading order). */
  words?: { s: number; e: number }[] | null;
}

/** ASS time: H:MM:SS.cc */
export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360_000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Text safe inside an ASS event (no override blocks); rows kept. */
const clean = (text: string): string => text.replace(/[{}\\]/g, '').replace(/[ \t]+/g, ' ').trim();
const rowsOf = (text: string): string[][] =>
  clean(text)
    .split(/\s*\n\s*/)
    .map((row) => row.split(/\s+/).filter(Boolean))
    .filter((row) => row.length);

/**
 * \k karaoke tags: each word held from when it is sung to when the next one is (centiseconds),
 * with the silence before the first word; rows broken with \N. Words without timing share the
 * line evenly.
 */
export function karaokeText(cue: Pick<LyricCue, 'begin' | 'end' | 'text' | 'words'>, tag: 'k' | 'kf'): string {
  const rows = rowsOf(cue.text);
  const parts = rows.flat();
  if (!parts.length) return '';
  const span = Math.max(0.2, cue.end - cue.begin);
  const timed = cue.words && cue.words.length === parts.length ? cue.words : null;
  const starts = timed ? timed.map((word) => Math.min(cue.end, Math.max(cue.begin, word.s))) : parts.map((_, index) => cue.begin + (index * span) / parts.length);
  const lead = Math.round((starts[0]! - cue.begin) * 100);
  const rowEnds = new Set<number>();
  rows.reduce((count, row) => {
    rowEnds.add(count + row.length - 1);
    return count + row.length;
  }, 0);
  const pieces = parts.map((word, index) => {
    const until = index + 1 < parts.length ? starts[index + 1]! : timed ? Math.min(cue.end, Math.max(starts[index]! + 0.1, timed[index]!.e)) : cue.end;
    const length = Math.max(1, Math.round((until - starts[index]!) * 100));
    const gap = index + 1 < parts.length ? (rowEnds.has(index) ? '\\N' : ' ') : '';
    return `{\\${tag}${length}}${word}${gap}`;
  });
  return `${lead > 0 ? `{\\k${lead}}` : ''}${pieces.join('')}`;
}

/**
 * Words that appear as they are sung: each hidden (fill, border and shadow) until its moment. \k
 * with a transparent secondary colour would still draw the unsung words' outline and shadow.
 */
export function revealText(cue: Pick<LyricCue, 'begin' | 'end' | 'text' | 'words'>): string {
  const rows = rowsOf(cue.text);
  const parts = rows.flat();
  if (!parts.length) return '';
  const span = Math.max(0.2, cue.end - cue.begin);
  const timed = cue.words && cue.words.length === parts.length ? cue.words : null;
  let index = 0;
  return rows
    .map((row) =>
      row
        .map((word) => {
          const at = timed ? Math.min(cue.end, Math.max(cue.begin, timed[index]!.s)) : cue.begin + (index * span) / parts.length;
          index += 1;
          const t = Math.max(0, Math.round((at - cue.begin) * 1000));
          return t > 0 ? `{\\alpha&HFF&\\t(${t},${t + 1},\\alpha&H00&)}${word}` : `{\\alpha&H00&}${word}`;
        })
        .join(' '),
    )
    .join('\\N');
}

/** ASS numpad alignment and the vertical margin for a look. */
function placement(look: LyricLook, height: number): { alignment: number; marginV: number } {
  const column = look.align === 'left' ? 1 : look.align === 'right' ? 3 : 2;
  if (look.position === 'top') return { alignment: 6 + column, marginV: Math.round(height * 0.08) };
  if (look.position === 'middle') return { alignment: 3 + column, marginV: 0 };
  if (look.position === 'lower-third') return { alignment: column, marginV: Math.round(height * 0.2) };
  return { alignment: column, marginV: Math.round(height * 0.07) };
}

/** Font size in pixels (the same rule as the text engine: a twelfth of the short side × size). */
export const lyricPx = (look: LyricLook, frame: { width: number; height: number }): number => Math.max(12, Math.round((Math.min(frame.width, frame.height) / 12) * look.size));

/** One [V4+ Styles] row for a look. Colours: primary = sung (karaoke) or the text, secondary = unsung. */
function styleRow(name: string, look: LyricLook, frame: { width: number; height: number }): string {
  const font = FONTS[look.font];
  const heavy = look.bold && 'boldFamily' in font;
  const size = lyricPx(look, frame);
  const scale = size / 60;
  const singing = look.sync === 'karaoke' || look.sync === 'light';
  const { alignment, marginV } = placement(look, frame.height);
  const side = Math.round(frame.width * 0.08);
  const boxed = look.band >= 0.05;
  const bandAlpha = Math.round((1 - look.band) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  return [
    `Style: ${name}`,
    heavy ? (font as { boldFamily: string }).boldFamily : font.family,
    size,
    assColor(singing ? look.accent : look.color),
    // Unsung words: the text colour (karaoke), invisible (appear as sung).
    assColor(look.color),
    // Box mode draws the band in the outline colour; otherwise the outline (the accent when it glows).
    boxed ? assColor('#000000', bandAlpha) : assColor(look.glow > 0 ? look.accent : look.outlineColor, look.glow > 0 ? '00' : '30'),
    assColor('#000000', '80'),
    look.bold && !heavy ? -1 : 0,
    look.italic ? -1 : 0,
    0,
    0,
    100,
    100,
    +(look.spacing * (frame.height / 1080)).toFixed(1),
    0,
    boxed ? 3 : 1,
    boxed ? +(size * 0.28).toFixed(1) : +(look.outline * scale + look.glow * 3 * scale).toFixed(1),
    +(look.shadow * scale).toFixed(1),
    alignment,
    side,
    side,
    marginV,
    1,
  ].join(',');
}

const ms = (seconds: number): number => Math.round(seconds * 1000);

/** One cue as an ASS event in its look's style. */
function event(cue: LyricCue, styleName: string, frame: { width: number; height: number }): string {
  const { look } = cue;
  const seconds = Math.max(0.3, cue.end - cue.begin);
  const inMs = look.in === 'none' ? 0 : Math.min(ms(look.inSec), ms(seconds * 0.5));
  const outMs = look.out === 'none' ? 0 : Math.min(ms(look.outSec), ms(seconds * 0.4));
  const end = ms(seconds);
  const glowBlur = look.glow > 0 && look.band < 0.05 ? `\\blur${+(1.5 + look.glow * 6).toFixed(1)}` : '';
  const tags: string[] = [];
  // Dragged into place: anchored on the line's centre (its side for left / right aligned looks).
  if (cue.place) {
    const anchor = look.align === 'left' ? 4 : look.align === 'right' ? 6 : 5;
    const side = Math.round(frame.width * 0.08);
    const x = look.align === 'left' ? Math.max(side, cue.place.x * frame.width - frame.width * 0.3) : look.align === 'right' ? Math.min(frame.width - side, cue.place.x * frame.width + frame.width * 0.3) : cue.place.x * frame.width;
    tags.push(`\\an${anchor}\\pos(${Math.round(x)},${Math.round(cue.place.y * frame.height)})`);
  }
  if (look.tilt) tags.push(`\\frz${-look.tilt}`);
  switch (look.in) {
    case 'glow':
      tags.push(`\\alpha&HFF&\\blur20\\t(0,${inMs},\\alpha&H00&${glowBlur || '\\blur0'})`);
      break;
    case 'zoom-in':
      tags.push(`\\fscx60\\fscy60\\t(0,${inMs},0.7,\\fscx100\\fscy100)`);
      break;
    case 'zoom-out':
      tags.push(`\\fscx140\\fscy140\\t(0,${inMs},0.6,\\fscx100\\fscy100)`);
      break;
    case 'pop':
      tags.push(`\\fscx72\\fscy72\\t(0,${Math.round(inMs * 0.65)},\\fscx108\\fscy108)\\t(${Math.round(inMs * 0.65)},${inMs},\\fscx100\\fscy100)`);
      break;
    case 'blur':
      tags.push(`\\blur20\\t(0,${inMs},${glowBlur || '\\blur0'})`);
      break;
    default:
      break;
  }
  if (glowBlur && look.in !== 'glow' && look.in !== 'blur') tags.push(glowBlur);
  const fadeIn = look.in === 'none' || look.in === 'glow' ? 0 : look.in === 'fade' || look.in === 'blur' ? inMs : Math.min(inMs, 120);
  if (fadeIn || outMs) tags.push(`\\fad(${fadeIn},${outMs})`);
  const from = Math.max(0, end - outMs);
  if (look.out === 'blur') tags.push(`\\t(${from},${end},\\blur20)`);
  if (look.out === 'zoom-in') tags.push(`\\t(${from},${end},\\fscx130\\fscy130)`);
  if (look.out === 'zoom-out') tags.push(`\\t(${from},${end},\\fscx70\\fscy70)`);

  const text = look.uppercase ? cue.text.toUpperCase() : cue.text;
  const body =
    look.sync === 'karaoke'
      ? karaokeText({ ...cue, text }, 'kf')
      : look.sync === 'light'
        ? karaokeText({ ...cue, text }, 'k')
        : look.sync === 'reveal'
          ? revealText({ ...cue, text })
        : rowsOf(text)
            .map((row) => row.join(' '))
            .join('\\N');
  return `Dialogue: 0,${assTime(cue.begin)},${assTime(cue.begin + seconds)},${styleName},,0,0,0,,${tags.length ? `{${tags.join('')}}` : ''}${body}`;
}

/** At most one lyric on screen at a time (a card's two rows are one cue): each ends as the next begins. */
export function settleCues(cues: readonly LyricCue[]): LyricCue[] {
  const sorted = [...cues].filter((cue) => clean(cue.text)).sort((a, b) => a.begin - b.begin);
  return sorted.map((cue, index) => {
    const next = sorted[index + 1];
    return next && next.begin < cue.end ? { ...cue, end: Math.max(cue.begin + 0.3, next.begin - 0.02) } : cue;
  });
}

/** The whole ASS file for the film's lyrics (one style row per distinct look). */
export function lyricsAss(cues: readonly LyricCue[], frame: { width: number; height: number }): string {
  const settled = settleCues(cues);
  const looks: { key: string; name: string; look: LyricLook }[] = [];
  const nameOf = (look: LyricLook): string => {
    const key = JSON.stringify(look);
    let found = looks.find((item) => item.key === key);
    if (!found) {
      found = { key, name: `L${looks.length}`, look };
      looks.push(found);
    }
    return found.name;
  };
  const events = settled.map((cue) => event(cue, nameOf(cue.look), frame));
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
    ...looks.map((item) => styleRow(item.name, item.look, frame)),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}
