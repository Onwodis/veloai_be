/**
 * Intro templates: the ways a music video introduces its song, designed as complete sequences
 * (the typography, the layout, the timing and the motion), filled with the project's own details:
 * the production company, the label, the artist, the song title, featuring, the album, the year
 * of release and the technical credits (directed by, director of photography, produced by…).
 *
 *   premiere          "A … production" → "… presents" → the title card, on black, slow and grand
 *   broadcast         the music-TV credit block, lower left over the first shot (artist, "song",
 *                     album, label · year, director)
 *   title-drop        a cold open, then the title lands over the picture after a chosen scene
 *   release           an editorial card: the song in italics, the release details typed below
 *   signature         the artist's name in script, the song in wide capitals
 *   opening-credits   a film's opening credits over the first shots, one credit at a time, then
 *                     the title
 *
 * A template is data: beats (moments) in order, each with text layers (a {token} sentence, a look,
 * a place on the frame, when it enters and leaves within the beat, an optional slow widening of
 * the letters) and hairline rules that draw across. A layer whose details are all empty is left
 * out ("Directed by {director}" with no director), and a beat with none of its details is skipped,
 * so a template never shows a blank or a dangling label.
 *
 * Where it plays (titles.ts → the master, studio/assemble.ts): on black before the film, over the
 * first shot, or over the picture right after a chosen scene. Drawn by libass with the bundled
 * fonts (media/textfx.ts): no AI, no tokens.
 *
 * KEEP IN SYNC with fe/src/utils/introTemplates.ts (the same data: the preview plays what the
 * master draws).
 */
import { assColor, stamp, textEvent, type TextFrame, type TextIn, type TextOut, type TextStyle } from '../media/textfx.js';

/* ------------------------------------------------------------------ looks */

const IVORY = '#EFE8D8';
const GOLD = '#D8B76A';

/** The type the templates are set in (each layer starts from one, then its own tweaks). */
const LOOKS = {
  /** Wide, quiet capitals: credits and small titles. */
  caps: { font: 'cinzel', size: 0.42, bold: false, italic: false, uppercase: true, spacing: 16, color: IVORY, accent: GOLD, glow: 0.12, outline: 0, shadow: 0.6, position: 'middle', align: 'center', in: 'fade', out: 'fade', inSec: 1.2, outSec: 0.9 },
  /** The song title in elegant italics. */
  italic: { font: 'playfair', size: 1.3, bold: false, italic: true, uppercase: false, spacing: 1, color: '#FFFFFF', accent: GOLD, glow: 0.04, outline: 0, shadow: 0.8, position: 'middle', align: 'center', in: 'blur', out: 'fade', inSec: 1.3, outSec: 0.9 },
  /** The broadcast block's name line. */
  bold: { font: 'montserrat', size: 0.58, bold: true, italic: false, uppercase: true, spacing: 3, color: '#FFFFFF', accent: GOLD, glow: 0, outline: 0.6, shadow: 1.4, position: 'middle', align: 'left', in: 'slide-left', out: 'fade', inSec: 0.6, outSec: 0.6 },
  /** The broadcast block's song line. */
  sans: { font: 'montserrat', size: 0.5, bold: false, italic: false, uppercase: false, spacing: 1, color: '#FFFFFF', accent: GOLD, glow: 0, outline: 0.5, shadow: 1.2, position: 'middle', align: 'left', in: 'slide-left', out: 'fade', inSec: 0.6, outSec: 0.6 },
  /** Small details: album, label, year, credits' roles. */
  small: { font: 'inter', size: 0.33, bold: false, italic: false, uppercase: true, spacing: 8, color: '#D9D2C2', accent: GOLD, glow: 0, outline: 0.3, shadow: 0.8, position: 'middle', align: 'center', in: 'fade', out: 'fade', inSec: 0.8, outSec: 0.6 },
  /** Release details, typed. */
  mono: { font: 'spacemono', size: 0.32, bold: false, italic: false, uppercase: true, spacing: 4, color: '#D9D2C2', accent: GOLD, glow: 0, outline: 0, shadow: 0.6, position: 'middle', align: 'center', in: 'typewriter', out: 'fade', inSec: 1.4, outSec: 0.6 },
  /** The artist's name, signed. */
  script: { font: 'greatvibes', size: 2.1, bold: false, italic: false, uppercase: false, spacing: 0, color: '#FFFFFF', accent: GOLD, glow: 0.25, outline: 0, shadow: 0.8, position: 'middle', align: 'center', in: 'zoom-out', out: 'fade', inSec: 1.6, outSec: 1 },
  /** The title, big: the title drop. */
  poster: { font: 'bebas', size: 2.2, bold: false, italic: false, uppercase: true, spacing: 6, color: '#FFFFFF', accent: GOLD, glow: 0.2, outline: 0.8, shadow: 2, position: 'middle', align: 'center', in: 'zoom-out', out: 'blur', inSec: 0.9, outSec: 0.8 },
} as const satisfies Record<string, TextStyle>;
export type IntroLook = keyof typeof LOOKS;

/* ------------------------------------------------------------------ templates */

interface TextLayer {
  kind: 'text';
  /** Words with {tokens}; pieces between " · " are dropped on their own when their details are empty. */
  text: string;
  look: IntroLook;
  /** Tweaks over the look. */
  over?: Partial<TextStyle>;
  /** Where (fractions of the frame): the point the text is aligned on (its align), centred vertically. */
  x: number;
  y: number;
  /** Seconds into the beat it enters, and leaves (default: the beat's end). */
  from: number;
  to?: number;
  /** Letter spacing it slowly widens by while on screen (the film-title breath), at 1080p. */
  track?: number;
}
interface RuleLayer {
  kind: 'rule';
  x: number;
  y: number;
  /** Fraction of the frame's width. */
  width: number;
  /** Grows from its centre, or from its left end. */
  align: 'center' | 'left';
  from: number;
  to?: number;
}
type Layer = TextLayer | RuleLayer;
interface Beat {
  seconds: number;
  layers: readonly Layer[];
  /** Played once per technical credit ({role}, {name}). */
  each?: 'credit';
}

/** before the film (on black) · over the first shot · right after a scene · inside a scene, from a chosen second of it. */
export const INTRO_PLACES = ['start', 'over-start', 'after-scene', 'in-scene'] as const;
export type IntroPlace = (typeof INTRO_PLACES)[number];

export const INTRO_TEMPLATES = {
  premiere: {
    label: 'The premiere',
    use: '“A … production”, “… presents”, then the title card: on black, slow and grand',
    place: 'start',
    beats: [
      { seconds: 4, layers: [{ kind: 'text', text: '{presenter}', look: 'caps', x: 0.5, y: 0.5, from: 0.3, to: 3.8, track: 10 }] },
      { seconds: 3.8, layers: [{ kind: 'text', text: '{label}', look: 'caps', x: 0.5, y: 0.5, from: 0.2, to: 3.6, track: 10 }] },
      {
        seconds: 5.8,
        layers: [
          { kind: 'text', text: '{artist}', look: 'caps', over: { size: 0.5, spacing: 22 }, x: 0.5, y: 0.37, from: 0.2, track: 6 },
          { kind: 'text', text: '“{song}”', look: 'italic', x: 0.5, y: 0.5, from: 0.7 },
          { kind: 'rule', x: 0.5, y: 0.6, width: 0.14, align: 'center', from: 1.4 },
          { kind: 'text', text: 'ft. {featuring} · {year}', look: 'small', x: 0.5, y: 0.67, from: 1.8 },
        ],
      },
    ],
  },
  broadcast: {
    label: 'Broadcast credit',
    use: 'The music-TV credit block, lower left over the first shot: artist, song, album, label, year, director',
    place: 'over-start',
    beats: [
      {
        seconds: 7,
        layers: [
          { kind: 'rule', x: 0.07, y: 0.655, width: 0.05, align: 'left', from: 0.1, to: 6.6 },
          { kind: 'text', text: '{artist}', look: 'bold', x: 0.07, y: 0.7, from: 0.2, to: 6.6 },
          { kind: 'text', text: '“{song}”', look: 'sans', x: 0.07, y: 0.755, from: 0.35, to: 6.6 },
          { kind: 'text', text: '{album}', look: 'small', over: { align: 'left', spacing: 4, in: 'slide-left', inSec: 0.6 }, x: 0.07, y: 0.8, from: 0.5, to: 6.6 },
          { kind: 'text', text: '{labelName} · {year}', look: 'small', over: { align: 'left', spacing: 4, in: 'slide-left', inSec: 0.6 }, x: 0.07, y: 0.835, from: 0.65, to: 6.6 },
          { kind: 'text', text: 'Director: {director}', look: 'small', over: { align: 'left', spacing: 4, in: 'slide-left', inSec: 0.6 }, x: 0.07, y: 0.87, from: 0.8, to: 6.6 },
        ],
      },
    ],
  },
  'title-drop': {
    label: 'Title drop',
    use: 'A cold open, then the title lands over the picture after the scene you choose',
    place: 'after-scene',
    beats: [
      {
        seconds: 5.2,
        layers: [
          { kind: 'text', text: '{artist}', look: 'caps', over: { size: 0.46, spacing: 24 }, x: 0.5, y: 0.37, from: 0.5, track: 8 },
          { kind: 'text', text: '{song}', look: 'poster', x: 0.5, y: 0.52, from: 0 },
          { kind: 'text', text: 'ft. {featuring}', look: 'small', x: 0.5, y: 0.65, from: 0.9 },
        ],
      },
    ],
  },
  release: {
    label: 'Release card',
    use: 'Editorial and calm: the song in italics, the label, year and director typed beneath',
    place: 'start',
    beats: [
      {
        seconds: 6.8,
        layers: [
          { kind: 'text', text: '{artist}', look: 'small', over: { size: 0.4, spacing: 18 }, x: 0.5, y: 0.3, from: 0.2 },
          { kind: 'text', text: '{song}', look: 'italic', over: { size: 1.45 }, x: 0.5, y: 0.46, from: 0.5 },
          { kind: 'rule', x: 0.5, y: 0.565, width: 0.1, align: 'center', from: 1.2 },
          { kind: 'text', text: '{labelName} · {year} · Directed by {director}', look: 'mono', x: 0.5, y: 0.625, from: 1.5 },
          { kind: 'text', text: 'From the album {album}', look: 'small', over: { size: 0.3, spacing: 6 }, x: 0.5, y: 0.68, from: 2.6 },
        ],
      },
    ],
  },
  signature: {
    label: 'Signature',
    use: 'The artist’s name signed in script, the song in wide capitals: soulful and luxurious',
    place: 'over-start',
    beats: [
      {
        seconds: 6.4,
        layers: [
          { kind: 'text', text: '{artist}', look: 'script', x: 0.5, y: 0.45, from: 0.2 },
          { kind: 'text', text: '{song}', look: 'caps', over: { size: 0.5, spacing: 26 }, x: 0.5, y: 0.6, from: 1, track: 8 },
          { kind: 'text', text: '{year}', look: 'small', x: 0.5, y: 0.67, from: 1.5 },
        ],
      },
    ],
  },
  'opening-credits': {
    label: 'Opening credits',
    use: 'Like a film: the production company, the label, each technical credit in turn, then the title',
    place: 'over-start',
    beats: [
      { seconds: 3.4, layers: [{ kind: 'text', text: '{presenter}', look: 'caps', x: 0.5, y: 0.79, from: 0.2, track: 6 }] },
      {
        seconds: 3.4,
        layers: [
          { kind: 'text', text: 'In association with', look: 'small', over: { size: 0.28 }, x: 0.5, y: 0.745, from: 0.2 },
          { kind: 'text', text: '{labelName}', look: 'caps', over: { size: 0.5 }, x: 0.5, y: 0.795, from: 0.35, track: 6 },
        ],
      },
      {
        seconds: 2.8,
        each: 'credit',
        layers: [
          { kind: 'text', text: '{role}', look: 'small', over: { size: 0.28 }, x: 0.5, y: 0.745, from: 0.15 },
          { kind: 'text', text: '{name}', look: 'caps', over: { size: 0.5 }, x: 0.5, y: 0.795, from: 0.3, track: 5 },
        ],
      },
      {
        seconds: 5.2,
        layers: [
          { kind: 'text', text: '{artist}', look: 'caps', over: { size: 0.5, spacing: 22 }, x: 0.5, y: 0.4, from: 0.2, track: 6 },
          { kind: 'text', text: '“{song}”', look: 'italic', x: 0.5, y: 0.52, from: 0.6 },
          { kind: 'rule', x: 0.5, y: 0.615, width: 0.12, align: 'center', from: 1.2 },
        ],
      },
    ],
  },
  monolith: {
    label: 'The monolith',
    use: 'A hairline draws across the whole frame, then the title lands huge over it: bold and modern',
    place: 'over-start',
    beats: [
      {
        seconds: 6,
        layers: [
          { kind: 'rule', x: 0.5, y: 0.5, width: 0.86, align: 'center', from: 0.1, to: 5.6 },
          { kind: 'text', text: '{artist}', look: 'small', over: { size: 0.36, spacing: 30 }, x: 0.5, y: 0.33, from: 0.8, track: 10 },
          { kind: 'text', text: '{song}', look: 'poster', over: { size: 3.1, spacing: 10, glow: 0.35 }, x: 0.5, y: 0.5, from: 1.1, track: 6 },
          { kind: 'text', text: 'ft. {featuring} · {year}', look: 'small', x: 0.5, y: 0.68, from: 1.9 },
        ],
      },
    ],
  },
  'neon-marquee': {
    label: 'Neon marquee',
    use: 'The artist signed in script, then the title flickers on in neon: night, club and R&B',
    place: 'start',
    beats: [
      {
        seconds: 6.4,
        layers: [
          { kind: 'text', text: '{artist}', look: 'script', over: { size: 1.4, glow: 0.6 }, x: 0.5, y: 0.34, from: 0.3 },
          { kind: 'text', text: '{song}', look: 'poster', over: { font: 'righteous', size: 1.9, uppercase: false, spacing: 2, color: '#FDF7FF', glow: 1, outline: 2, in: 'glow', out: 'glow', inSec: 1.1, outSec: 0.8 }, x: 0.5, y: 0.53, from: 1.1 },
          { kind: 'text', text: '{labelName} · {year}', look: 'small', x: 0.5, y: 0.7, from: 2.2 },
        ],
      },
    ],
  },
  chapter: {
    label: 'Chapter card',
    use: 'Like the first page of a novel: “Chapter one”, the song in italics, the artist typed beneath',
    place: 'start',
    beats: [
      {
        seconds: 7.2,
        layers: [
          { kind: 'text', text: 'Chapter one', look: 'small', over: { size: 0.3, spacing: 20 }, x: 0.5, y: 0.34, from: 0.3, track: 8 },
          { kind: 'rule', x: 0.5, y: 0.4, width: 0.05, align: 'center', from: 0.9 },
          { kind: 'text', text: '{song}', look: 'italic', over: { size: 1.7 }, x: 0.5, y: 0.5, from: 1.2 },
          { kind: 'text', text: '{artist} · {year}', look: 'mono', x: 0.5, y: 0.62, from: 2.2 },
        ],
      },
    ],
  },
  'hard-cuts': {
    label: 'Hard cuts',
    use: 'Three slams on the beat (the artist, the title, the feature), then the title holds: hip-hop and drill',
    place: 'over-start',
    beats: [
      { seconds: 1.3, layers: [{ kind: 'text', text: '{artist}', look: 'poster', over: { font: 'anton', size: 2.4, spacing: 2, outline: 3, shadow: 3, in: 'pop', out: 'none', inSec: 0.35 }, x: 0.5, y: 0.5, from: 0 }] },
      { seconds: 1.3, layers: [{ kind: 'text', text: '{song}', look: 'poster', over: { font: 'anton', size: 2.8, spacing: 2, outline: 3, shadow: 3, in: 'pop', out: 'none', inSec: 0.35 }, x: 0.5, y: 0.5, from: 0 }] },
      { seconds: 1.3, layers: [{ kind: 'text', text: 'ft. {featuring}', look: 'poster', over: { font: 'anton', size: 1.8, spacing: 2, outline: 3, shadow: 3, in: 'pop', out: 'none', inSec: 0.35 }, x: 0.5, y: 0.5, from: 0 }] },
      {
        seconds: 4,
        layers: [
          { kind: 'text', text: '{song}', look: 'poster', over: { font: 'anton', size: 2.2, spacing: 3, outline: 2, shadow: 3, in: 'zoom-out', inSec: 0.5 }, x: 0.5, y: 0.48, from: 0 },
          { kind: 'text', text: '{artist}', look: 'bold', over: { align: 'center', size: 0.5, spacing: 12, in: 'fade' }, x: 0.5, y: 0.62, from: 0.4 },
        ],
      },
    ],
  },
  blockbuster: {
    label: 'Blockbuster',
    use: 'A film trailer: slow wide lines one after another on black, then the title glows in, enormous',
    place: 'start',
    beats: [
      { seconds: 3.2, layers: [{ kind: 'text', text: '{presenter}', look: 'caps', over: { size: 0.5 }, x: 0.5, y: 0.5, from: 0.2, track: 14 }] },
      { seconds: 3.2, layers: [{ kind: 'text', text: 'A film by {director}', look: 'caps', over: { size: 0.5 }, x: 0.5, y: 0.5, from: 0.2, track: 14 }] },
      {
        seconds: 6,
        layers: [
          { kind: 'text', text: '{song}', look: 'caps', over: { size: 1.5, spacing: 18, glow: 0.45, color: '#FFFFFF', in: 'glow', inSec: 1.8, outSec: 1.2 }, x: 0.5, y: 0.47, from: 0.2, track: 12 },
          { kind: 'text', text: '{artist} · ft. {featuring}', look: 'small', x: 0.5, y: 0.6, from: 1.6 },
          { kind: 'text', text: '{year}', look: 'small', over: { size: 0.28 }, x: 0.5, y: 0.65, from: 2.2 },
        ],
      },
    ],
  },
} as const satisfies Record<string, { label: string; use: string; place: IntroPlace; beats: Beat[] }>;
export type IntroTemplateId = keyof typeof INTRO_TEMPLATES;
export const INTRO_TEMPLATE_IDS = Object.keys(INTRO_TEMPLATES) as [IntroTemplateId, ...IntroTemplateId[]];

/** The accents offered (the rules, the glow): gold first. */
export const INTRO_ACCENTS = ['#D8B76A', '#E9E4DA', '#C9A0A0', '#9FC3D9'] as const;

/* ------------------------------------------------------------------ the details */

export interface IntroDetails {
  presenter: string;
  label: string;
  artist: string;
  song: string;
  featuring: string;
  director: string;
  album?: string | undefined;
  year?: string | undefined;
  credits?: { role: string; name: string }[] | undefined;
}

type Values = Record<string, string>;

/** The {tokens}: the details as written, the label's bare name, every credit (with the director first). */
export function introValues(details: IntroDetails): { values: Values; credits: { role: string; name: string }[] } {
  const values: Values = {
    presenter: details.presenter.trim(),
    label: details.label.trim(),
    // "Mavin Records presents" → "Mavin Records" where a template names the label.
    labelName: details.label.trim().replace(/\s+presents?\.?$/i, '').trim(),
    artist: details.artist.trim(),
    song: details.song.trim(),
    featuring: details.featuring.trim(),
    album: (details.album ?? '').trim(),
    year: (details.year ?? '').trim(),
    director: details.director.trim(),
  };
  const credits = (details.credits ?? []).map((credit) => ({ role: credit.role.trim(), name: credit.name.trim() })).filter((credit) => credit.role && credit.name);
  if (values['director'] && !credits.some((credit) => /direct(ed|or)\b/i.test(credit.role) && !/photograph/i.test(credit.role))) credits.unshift({ role: 'Directed by', name: values['director'] });
  return { values, credits };
}

const TOKEN = /\{(\w+)\}/g;

/** The sentence with its details in; a " · " piece whose details are all empty is dropped. */
export function fillText(template: string, values: Values): string {
  return template
    .split(' · ')
    .map((piece) => {
      const names = [...piece.matchAll(TOKEN)].map((match) => match[1]!);
      if (names.length && names.every((name) => !(values[name] ?? '').trim())) return '';
      return piece.replace(TOKEN, (_, name: string) => values[name] ?? '').trim();
    })
    .filter(Boolean)
    .join(' · ');
}

export type ResolvedLayer =
  | { kind: 'text'; text: string; style: TextStyle; x: number; y: number; from: number; to: number; track: number }
  | { kind: 'rule'; x: number; y: number; width: number; align: 'center' | 'left'; color: string; from: number; to: number };
export interface ResolvedBeat {
  start: number;
  seconds: number;
  layers: ResolvedLayer[];
}

/** The template with the details in: the beats that have something to show, timed from 0. */
export function resolveIntro(id: IntroTemplateId, details: IntroDetails, accent?: string, fit?: IntroFit | null): { beats: ResolvedBeat[]; seconds: number } {
  const template = INTRO_TEMPLATES[id];
  const { values, credits } = introValues(details);
  const beats: ResolvedBeat[] = [];
  let at = 0;
  const add = (beat: Beat, own: Values): void => {
    let filled = false;
    const layers: ResolvedLayer[] = [];
    for (const layer of beat.layers) {
      const to = Math.min(beat.seconds, layer.to ?? beat.seconds);
      if (layer.kind === 'rule') {
        layers.push({ kind: 'rule', x: layer.x, y: layer.y, width: layer.width, align: layer.align, color: accent ?? GOLD, from: layer.from, to });
        continue;
      }
      const text = fillText(layer.text, own);
      if (!text) continue;
      if (layer.text.includes('{')) filled = true;
      const style: TextStyle = { ...LOOKS[layer.look], ...(layer.over ?? {}), ...(accent ? { accent } : {}) };
      layers.push({ kind: 'text', text, style, x: layer.x, y: layer.y, from: layer.from, to, track: layer.track ?? 0 });
    }
    if (!filled) return;
    beats.push({ start: at, seconds: beat.seconds, layers });
    at += beat.seconds;
  };
  for (const beat of template.beats as readonly Beat[]) {
    if (beat.each === 'credit') for (const credit of credits) add(beat, { ...values, ...credit });
    else add(beat, values);
  }
  return fitIntro({ beats, seconds: at }, fit);
}

/**
 * The artist's timing of the intro on the timeline (dragged there like an event): its length (the whole
 * template stretched or squeezed to it, its animations with it) and how it enters and leaves (the first
 * beat's lines come in with `enter` over `enterSec`, the last beat's leave with `exit` over `exitSec`).
 */
export interface IntroFit {
  seconds?: number | undefined;
  enter?: TextIn | undefined;
  enterSec?: number | undefined;
  exit?: TextOut | undefined;
  exitSec?: number | undefined;
}
/** How far a template stretches (× its own length) before it would look wrong. */
export const INTRO_STRETCH = { min: 0.4, max: 3 } as const;

/** The intro's length for a wanted length (inside INTRO_STRETCH of the template's own). */
export function fittedSeconds(natural: number, wanted: number | undefined): number {
  if (!natural || !wanted) return natural;
  return Math.min(natural * INTRO_STRETCH.max, Math.max(natural * INTRO_STRETCH.min, wanted));
}

/** The resolved intro timed to the artist's fit. */
export function fitIntro(resolved: { beats: ResolvedBeat[]; seconds: number }, fit: IntroFit | null | undefined): { beats: ResolvedBeat[]; seconds: number } {
  if (!fit || !resolved.beats.length) return resolved;
  const seconds = fittedSeconds(resolved.seconds, fit.seconds);
  const k = resolved.seconds ? seconds / resolved.seconds : 1;
  const last = resolved.beats.length - 1;
  // The lines that leave last (with the last beat's end or a little before it) take the exit.
  const lastOut = Math.max(0, ...(resolved.beats[last]?.layers ?? []).filter((layer) => layer.kind === 'text').map((layer) => layer.to));
  const r = (value: number): number => +value.toFixed(3);
  const fade = (value: number): number => r(Math.min(4, Math.max(0.1, value)));
  const beats = resolved.beats.map((beat, index): ResolvedBeat => ({
    start: r(beat.start * k),
    seconds: r(beat.seconds * k),
    layers: beat.layers.map((layer): ResolvedLayer => {
      const from = r(layer.from * k);
      const to = r(layer.to * k);
      if (layer.kind === 'rule') return { ...layer, from, to };
      let style: TextStyle = { ...layer.style, inSec: fade(layer.style.inSec * k), outSec: fade(layer.style.outSec * k) };
      if (index === 0) style = { ...style, ...(fit.enter ? { in: fit.enter } : {}), ...(fit.enterSec !== undefined ? { inSec: fade(fit.enterSec) } : {}) };
      if (index === last && layer.to >= lastOut - 0.05) style = { ...style, ...(fit.exit ? { out: fit.exit } : {}), ...(fit.exitSec !== undefined ? { outSec: fade(fit.exitSec) } : {}) };
      return { ...layer, from, to, style };
    }),
  }));
  return { beats, seconds: r(seconds) };
}

/* ------------------------------------------------------------------ ASS */

/**
 * The intro as ASS: its style rows (one per text layer) and its events, starting `start` seconds
 * into the file. `prefix` keeps the style names apart from the file's other styles.
 */
export function introAss(
  id: IntroTemplateId,
  details: IntroDetails,
  frame: TextFrame,
  start: number,
  accent?: string,
  prefix = 'Intro',
  fit?: IntroFit | null,
  /**
   * Cut to this stretch of the file (an export between markers): what is already on screen at `from`
   * shows from its first frame (no entrance again), what is still on at `to` is cut there.
   */
  window?: { from: number; to: number },
): { styles: { name: string; style: TextStyle }[]; events: string[]; seconds: number } {
  const { beats, seconds } = resolveIntro(id, details, accent, fit);
  const styles: { name: string; style: TextStyle }[] = [];
  const events: string[] = [];
  const scale = frame.height / 1080;
  beats.forEach((beat, beatIndex) => {
    beat.layers.forEach((layer, layerIndex) => {
      let begin = start + beat.start + layer.from;
      let length = Math.max(0.5, layer.to - layer.from);
      let entered = false;
      let cutOff = false;
      if (window) {
        if (begin + length <= window.from + 0.05 || begin >= window.to - 0.05) return;
        if (begin < window.from) {
          length -= window.from - begin;
          begin = window.from;
          entered = true;
        }
        if (begin + length > window.to) {
          length = window.to - begin;
          cutOff = true;
        }
      }
      const x = Math.round(frame.width * layer.x);
      const y = Math.round(frame.height * layer.y);
      if (layer.kind === 'rule') {
        const width = Math.max(2, Math.round(frame.width * layer.width));
        const height = Math.max(1, Math.round(frame.height * 0.0016));
        const grow = entered ? 0 : Math.min(900, Math.round(length * 1000 * 0.5));
        const out = cutOff ? 0 : Math.min(800, Math.round(length * 1000 * 0.3));
        const tags = `\\an${layer.align === 'left' ? 4 : 5}\\pos(${x},${y})\\bord0\\shad0\\blur0.6\\1c${assColor(layer.color)}\\fscx0\\t(0,${grow},0.5,\\fscx100)\\fad(250,${out})\\p1`;
        if (!styles.some((item) => item.name === `${prefix}Rule`)) styles.push({ name: `${prefix}Rule`, style: { ...LOOKS.small } });
        events.push(`Dialogue: 1,${stamp(begin)},${stamp(begin + length)},${prefix}Rule,,0,0,0,,{${tags}}m 0 0 l ${width} 0 l ${width} ${height} l 0 ${height}{\\p0}`);
        return;
      }
      const name = `${prefix}${beatIndex + 1}x${layerIndex + 1}`;
      const style: TextStyle = { ...layer.style, ...(entered ? { in: 'none' as const } : {}), ...(cutOff ? { out: 'none' as const } : {}) };
      styles.push({ name, style });
      // The film-title breath: the letters drift apart while the line is on screen.
      const spacing = +(layer.style.spacing * scale).toFixed(1);
      const extra = layer.track > 0 ? `\\fsp${spacing}\\t(0,${Math.round(length * 1000)},\\fsp${+(spacing + layer.track * scale).toFixed(1)})` : undefined;
      events.push(textEvent({ styleName: name, style, text: layer.text, start: begin, seconds: length, frame, layer: 2, at: { x, y }, ...(extra ? { extra } : {}) }));
    });
  });
  return { styles, events, seconds };
}
