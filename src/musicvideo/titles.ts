/**
 * Opening titles for a music video, the way real ones open:
 *
 *   prologue    optional story text cards on black BEFORE the song starts
 *               ("Lagos, 2019. She left without a word…"), words revealed
 *               one by one, then a slow fade
 *   credits     "A XYZ FILMS PRODUCTION" → "XYZ RECORDS PRESENTS" →
 *               ARTIST / "SONG TITLE" (ft. …), letter-spaced, fading in and
 *               out, either over the intro footage or on black before it
 *   intro       or a designed intro template (introTemplates.ts: the premiere,
 *               the broadcast credit block, a title drop, a release card…)
 *               with the album, the year and the technical credits, played
 *               on black before the film, over the first shot, or over the
 *               picture right after a chosen scene
 *   write-ups   text cards over the video at chosen moments
 *   end credit  "Directed by …" and the publishing rights over the last seconds
 *
 * Every part is drawn by the text engine (media/textfx.ts): a template for the
 * set (music intro, cinematic, neon…) and per-part tweaks (font, size, weight,
 * colour, glow, entrance / exit animation). The director proposes them in the
 * director's room; the artist edits and switches them on. Rendered with libass
 * at the master with the bundled fonts (no AI, no tokens).
 */
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { assHeader, stamp, TEXT_IN, TEXT_OUT, TEXT_TEMPLATE_IDS, templateStyle, textEvent, textStyleSchema, type TextFrame, type TextStyle, type TextTemplateId } from '../media/textfx.js';
import { INTRO_PLACES, INTRO_TEMPLATE_IDS, introAss, resolveIntro } from './introTemplates.js';

export const TITLE_STYLES = ['classic', 'minimal', 'typewriter', 'bold'] as const;
export type TitleStyle = (typeof TITLE_STYLES)[number];

const field = (max: number) => z.string().trim().max(max);

export const titlesSchema = z.strictObject({
  enabled: z.boolean(),
  /** e.g. "A Sunset Films production" */
  presenter: field(80),
  /** e.g. "Mavin Records presents" */
  label: field(80),
  artist: field(80),
  song: field(80),
  featuring: field(80),
  /** End credit: "Directed by …" (empty = none). */
  director: field(80),
  /** Story text cards on black before the song. */
  prologue: z.array(z.strictObject({ text: z.string().trim().min(1).max(220), seconds: z.number().min(2).max(10) })).max(5),
  /** The original four looks (kept for titles saved before templates; `template` wins when set). */
  style: z.enum(TITLE_STYLES),
  /** Credits over the intro footage, or on black before the song (after the prologue). */
  placement: z.enum(['over-intro', 'on-black']),
  /** Over the intro: the second of the video the credit cards start at (dragged on the storyboard's Intro lane; default 0.8). */
  creditsAt: z.number().min(0).max(3600).optional(),
  /** The text template for the whole set (media/textfx.ts): font, colours, glow, animations. */
  template: z.enum(TEXT_TEMPLATE_IDS).optional(),
  /** The artist's own tweaks per part (size, font, colour, entrance…), over the template. */
  looks: z
    .strictObject({
      title: textStyleSchema.optional(),
      credit: textStyleSchema.optional(),
      story: textStyleSchema.optional(),
      end: textStyleSchema.optional(),
      rights: textStyleSchema.optional(),
      writeUp: textStyleSchema.optional(),
    })
    .optional(),
  /** Publishing rights / copyright lines over the last seconds ("℗ 2026 … · © 2026 …"). */
  rights: z.string().trim().max(300).optional(),
  /** Text cards over the video at chosen moments (seconds from the start of the video). */
  writeUps: z.array(z.strictObject({ text: z.string().trim().min(1).max(220), at: z.number().min(0).max(3600), seconds: z.number().min(1.5).max(15) })).max(12).optional(),
  /** Release details the intro templates show. */
  album: field(80).optional(),
  /** Year (or date) of release, e.g. "2026". */
  year: field(20).optional(),
  /** Technical credits ("Director of photography" · "Ada Obi"); "Directed by" comes from `director`. */
  credits: z.array(z.strictObject({ role: field(40).min(1), name: field(80).min(1) })).max(6).optional(),
  /**
   * A designed intro (introTemplates.ts) in place of the plain credit cards: where it plays, on
   * black before the film, over the first shot, or over the picture right after a scene.
   */
  intro: z
    .strictObject({
      template: z.enum(INTRO_TEMPLATE_IDS),
      at: z.enum(INTRO_PLACES),
      /** The scene it follows (after-scene) or plays inside (in-scene). */
      sceneId: z.string().trim().min(1).max(64).optional(),
      /** in-scene: seconds into that scene where the intro starts (snapped to a beat by the timeline). */
      offset: z.number().min(0).max(60).optional(),
      /** The rules' and the glow's colour. */
      accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      /** Its length on the timeline (the template stretched / squeezed to it, introTemplates.ts fitIntro). */
      seconds: z.number().min(1).max(90).optional(),
      /** How it comes in and leaves (the first beat's lines / the last beat's), and over how long. */
      enter: z.enum(TEXT_IN).optional(),
      enterSec: z.number().min(0.1).max(4).optional(),
      exit: z.enum(TEXT_OUT).optional(),
      exitSec: z.number().min(0.1).max(4).optional(),
    })
    .nullable()
    .optional(),
});
export type Titles = z.infer<typeof titlesSchema>;

export function defaultTitles(artist: string, song: string): Titles {
  return { enabled: false, presenter: '', label: '', artist, song, featuring: '', director: '', prologue: [], style: 'classic', placement: 'over-intro' };
}

export function parseTitles(value: unknown, artist: string, song: string): Titles {
  const parsed = titlesSchema.safeParse(value);
  return parsed.success ? parsed.data : defaultTitles(artist, song);
}

/* ------------------------------------------------------------------ timing */

/** The intro template's length (0 without one). */
export const introSeconds = (titles: Titles): number => (titles.intro ? resolveIntro(titles.intro.template, titles, titles.intro.accent, titles.intro).seconds : 0);

/** Seconds of credit cards on black (0 when they sit over the intro). */
function blackCreditSeconds(titles: Titles): number {
  // A designed intro replaces the plain credit cards: on black only when it plays before the film.
  if (titles.intro) return titles.intro.at === 'start' ? introSeconds(titles) : 0;
  if (titles.placement !== 'on-black') return 0;
  return (titles.presenter ? 3.4 : 0) + (titles.label ? 3.4 : 0) + (titles.artist || titles.song ? 4.6 : 0);
}

/** Total seconds added before the song starts. */
export function openingSeconds(titles: Titles | null): number {
  if (!titles?.enabled) return 0;
  const prologue = titles.prologue.reduce((sum, card) => sum + card.seconds, 0);
  const total = prologue + blackCreditSeconds(titles);
  return total > 0 ? total + 0.6 : 0;
}

/* ------------------------------------------------------------------ looks (media/textfx.ts) */

/** The parts of the title set, each with its own look. */
export const TITLE_ROLES = ['title', 'credit', 'story', 'end', 'rights', 'writeUp'] as const;
export type TitleRole = (typeof TITLE_ROLES)[number];

/** Titles saved before templates existed keep their look. */
const LEGACY_TEMPLATE: Record<TitleStyle, TextTemplateId> = { classic: 'cinematic', minimal: 'minimal', typewriter: 'typewriter', bold: 'impact' };

/** The template in effect: the chosen one, else the one the old style maps to. */
export const titleTemplate = (titles: Pick<Titles, 'template' | 'style'>): TextTemplateId => titles.template ?? LEGACY_TEMPLATE[titles.style];

/**
 * Each part's look: derived from the template (the title in it, credits small and quiet, story
 * cards and write-ups as readable paragraphs, the publishing rights small at the bottom), then the
 * artist's own tweaks per part on top.
 */
export function titleLooks(titles: Pick<Titles, 'template' | 'style' | 'looks'>): Record<TitleRole, TextStyle> {
  const id = titleTemplate(titles);
  const look = templateStyle(id);
  const centred = { position: 'middle', align: 'center' } as const;
  const readable: TextStyle['font'][] = ['cinzel', 'playfair', 'spacemono', 'inter', 'montserrat', 'poppins'];
  const story: TextStyle = { ...templateStyle('write-up'), ...(readable.includes(look.font) ? { font: look.font } : {}), color: look.color, ...centred };
  const credit: TextStyle = {
    ...look,
    ...centred,
    size: Math.max(0.4, +(look.size * 0.42).toFixed(2)),
    glow: +(look.glow * 0.5).toFixed(2),
    in: look.in === 'typewriter' ? 'typewriter' : 'fade',
    out: 'fade',
  };
  const derived: Record<TitleRole, TextStyle> = {
    title: { ...look, ...centred },
    credit,
    story,
    end: { ...credit, position: 'lower-third' },
    rights: templateStyle('publishing-rights'),
    writeUp: { ...story, position: 'lower-third', size: Math.min(story.size, 0.7) },
  };
  for (const role of TITLE_ROLES) {
    const own = titles.looks?.[role];
    if (own) derived[role] = own;
  }
  return derived;
}

/* ------------------------------------------------------------------ ASS */

export type Frame = TextFrame;

const STYLE_NAME: Record<TitleRole, string> = { title: 'Title', credit: 'Credit', story: 'Story', end: 'End', rights: 'Rights', writeUp: 'WriteUp' };

function header(frame: Frame, looks: Record<TitleRole, TextStyle>): string[] {
  return assHeader(
    frame,
    TITLE_ROLES.map((role) => ({ name: STYLE_NAME[role], style: looks[role] })),
  );
}

const line = (role: TitleRole, looks: Record<TitleRole, TextStyle>, frame: Frame, text: string, start: number, seconds: number): string =>
  textEvent({ styleName: STYLE_NAME[role], style: looks[role], text, start, seconds, frame });

/** Where the plain credit cards sit over the picture: from this second of the video (0.8 s in). */
export const CREDITS_OVER_INTRO_AT = 0.8;

/**
 * The plain credit cards (no designed intro) as the full video draws them over its first shots, for an
 * export between markers: `shift` is the In marker (seconds into the video), so cards already playing
 * there show from the first frame, cut, and cards past the end are dropped. False: nothing to draw.
 */
export async function writeCreditsAss(titles: Titles, file: string, frame: Frame & { total: number; shift: number }): Promise<boolean> {
  if (!titles.enabled || titles.intro || titles.placement !== 'over-intro') return false;
  const events = creditEvents(titles, titleLooks(titles), frame, titles.creditsAt ?? CREDITS_OVER_INTRO_AT, { from: frame.shift, to: frame.shift + frame.total });
  if (!events.length) return false;
  await writeFile(file, [...header(frame, titleLooks(titles)), ...events, ''].join('\n'), 'utf8');
  return true;
}

function creditEvents(titles: Titles, looks: Record<TitleRole, TextStyle>, frame: Frame, start: number, window?: { from: number; to: number }): string[] {
  const events: string[] = [];
  let at = start;
  const card = (role: TitleRole, text: string, seconds: number): void => {
    if (!window) events.push(line(role, looks, frame, text, at, seconds));
    else {
      // Cut to the export: on the export's own clock, only what falls between the markers.
      const from = Math.max(at, window.from);
      const to = Math.min(at + seconds, window.to);
      if (to - from >= 0.3) events.push(line(role, looks, frame, text, from - window.from, to - from));
    }
    at += seconds;
  };
  if (titles.presenter) card('credit', titles.presenter, 3.4);
  if (titles.label) card('credit', titles.label, 3.4);
  if (titles.artist || titles.song) {
    const song = titles.song ? (titleTemplate(titles) === 'minimal' ? titles.song : `“${titles.song}”`) : '';
    card('title', [titles.artist, song, titles.featuring ? `ft. ${titles.featuring}` : ''].filter(Boolean).join('\n'), 4.6);
  }
  return events;
}

/**
 * The opening on black: story cards then (when placed on black) the credits. Returns its length,
 * or 0 when there is nothing to put on black.
 */
export async function writeOpeningAss(titles: Titles, file: string, frame: Frame): Promise<number> {
  const seconds = openingSeconds(titles);
  if (seconds === 0) return 0;
  const looks = titleLooks(titles);
  const events: string[] = [];
  const extra: { name: string; style: TextStyle }[] = [];
  let at = 0.3;
  for (const card of titles.prologue) {
    events.push(line('story', looks, frame, card.text, at, card.seconds));
    at += card.seconds;
  }
  if (titles.intro?.at === 'start') {
    const intro = introAss(titles.intro.template, titles, frame, at, titles.intro.accent, 'Intro', titles.intro);
    extra.push(...intro.styles);
    events.push(...intro.events);
  } else if (!titles.intro && titles.placement === 'on-black') events.push(...creditEvents(titles, looks, frame, at));
  await writeFile(file, [...withStyles(header(frame, looks), frame, extra), ...events, ''].join('\n'), 'utf8');
  return seconds;
}

/**
 * Text drawn over the finished video: the credits over the intro (when placed there), the
 * write-ups at their times, the "Directed by" credit and the publishing rights over the last
 * seconds. Returns false when there is nothing to draw.
 */
export async function writeOverlayAss(
  titles: Titles,
  file: string,
  frame: Frame & {
    total: number;
    scenes?: { id: string; start: number }[];
    /** An export between markers: the intro stays exactly where it sits (it may start before 0 or run past the end) and is cut to the file. */
    exact?: boolean;
  },
): Promise<boolean> {
  if (!titles.enabled) return false;
  const looks = titleLooks(titles);
  const events: string[] = [];
  const extra: { name: string; style: TextStyle }[] = [];
  if (titles.intro && titles.intro.at !== 'start') {
    // Over the first shot, or over the picture right after the chosen scene (the next scene's first moment).
    const length = introSeconds(titles);
    let start = 0.8;
    if (titles.intro.at === 'after-scene' && titles.intro.sceneId && frame.scenes) {
      const index = frame.scenes.findIndex((scene) => scene.id === titles.intro?.sceneId);
      const next = index >= 0 ? frame.scenes[index + 1] : undefined;
      if (next) start = next.start + 0.25;
    } else if (titles.intro.at === 'in-scene' && titles.intro.sceneId && frame.scenes) {
      // Inside the chosen scene, from the second the artist dropped it on.
      const scene = frame.scenes.find((item) => item.id === titles.intro?.sceneId);
      if (scene) start = scene.start + (titles.intro.offset ?? 0);
      else return writeOverlayAss({ ...titles, intro: { ...titles.intro, at: 'over-start' } }, file, frame);
    }
    // Always whole on screen: a short cut pulls it earlier (an exact export cuts it at its edges instead).
    if (!frame.exact) start = Math.max(0, Math.min(start, frame.total - length - 0.4));
    if (length > 0 && (frame.exact ? start < frame.total - 0.05 && start + length > 0.05 : length < frame.total)) {
      const intro = introAss(titles.intro.template, titles, frame, start, titles.intro.accent, 'Intro', titles.intro, frame.exact ? { from: 0, to: frame.total } : undefined);
      extra.push(...intro.styles);
      events.push(...intro.events);
    }
  } else if (!titles.intro && titles.placement === 'over-intro') {
    // Fit inside the first half of the video for very short cuts.
    // Where the artist put them on the storyboard (default 0.8 s in), pulled in so a short cut still shows them whole.
    const start = Math.max(0, Math.min(titles.creditsAt ?? CREDITS_OVER_INTRO_AT, frame.total - 11.4 - 0.4));
    const credits = creditEvents(titles, looks, frame, start);
    const scale = Math.min(1, (frame.total * 0.5) / 12);
    events.push(...(scale < 1 ? credits.map((event) => scaleEvent(event, scale)) : credits));
  }
  for (const card of titles.writeUps ?? []) {
    if (card.at >= frame.total - 0.5) continue;
    events.push(line('writeUp', looks, frame, card.text, card.at, Math.min(card.seconds, frame.total - card.at)));
  }
  const tail = Math.min(5.5, frame.total * 0.3);
  if (titles.director && frame.total > 8) events.push(line('end', looks, frame, `Directed by ${titles.director}`, frame.total - tail, tail - 0.3));
  if (titles.rights?.trim() && frame.total > 4) events.push(line('rights', looks, frame, titles.rights.trim(), frame.total - tail, tail - 0.3));
  if (events.length === 0) return false;
  await writeFile(file, [...withStyles(header(frame, looks), frame, extra), ...events, ''].join('\n'), 'utf8');
  return true;
}

/** The header with the intro's own style rows added to [V4+ Styles] (before the events). */
function withStyles(head: string[], frame: Frame, styles: { name: string; style: TextStyle }[]): string[] {
  if (!styles.length) return head;
  const rows = assHeader(frame, styles).filter((row) => row.startsWith('Style: '));
  const events = head.indexOf('[Events]');
  // The blank line before [Events] stays where it is.
  return [...head.slice(0, events - 1), ...rows, ...head.slice(events - 1)];
}

/** Compresses an event's timing (for videos too short for the full sequence). */
function scaleEvent(event: string, scale: number): string {
  return event.replace(/^Dialogue: (\d+),([\d:.]+),([\d:.]+),/, (_, layer: string, a: string, b: string) => `Dialogue: ${layer},${stamp(parse(a) * scale)},${stamp(parse(b) * scale)},`);
}
const parse = (value: string): number => {
  const [h, m, s] = value.split(':');
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
};
