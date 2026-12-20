/**
 * CapCut-style per-clip edits (studio_scenes.edits, migration studio/016),
 * rendered at assembly in each clip's conform pass:
 *
 *   trimIn     start the take later (seconds)
 *   speed      0.5×-2× (no frame interpolation: real footage speed-ramps)
 *   reverse    play backwards
 *   look       a per-clip grade from LOOKS (on top of the film's finish)
 *   adjust     brightness / contrast / saturation / warmth
 *   zoom       a slow push-in or pull-out over the clip ("Ken Burns", subtle)
 *   texts      titles / captions: text, timing within the clip, position, size
 *   effects    shake, glitch, RGB split, strobe, beat pulse, VHS, grain, vignette, bars, glow…
 *              for a window of the clip (the shared library: media/fxLibrary.ts)
 *   camera     camera moves in post, timed to the song (media/camera.ts: push in, rush in / out,
 *              wind-up rush, close punch-in, crash zoom, kick snaps, camera hits, drift, dutch roll,
 *              pan, orbit, breathe, rack focus); the director places them from the music (smartCamera)
 *
 * The browser previews the same edits with CSS filters and playbackRate, so
 * the timeline looks like the export.
 */
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { assHeader, TEXT_TEMPLATE_IDS, templateStyle, textEvent, textStyleSchema, type TextStyle } from '../media/textfx.js';
import { LOOK_IDS, LOOKS, type Look } from './cinema.js';
import { effectFilters, effectSchema } from '../media/fxLibrary.js';
import { cameraMoveSchema, cameraRender, type CameraMove, type CameraRender } from '../media/camera.js';

export const textOverlaySchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  text: z.string().trim().min(1).max(300),
  start: z.number().min(0).max(60),
  end: z.number().min(0).max(60),
  /** Legacy quick settings (texts saved before the text engine); `look` wins when set. */
  position: z.enum(['top', 'center', 'bottom', 'lower-third']).default('lower-third'),
  size: z.enum(['s', 'm', 'l']).default('m'),
  style: z.enum(['clean', 'bold', 'serif']).default('clean'),
  /** The text engine template this text started from (media/textfx.ts). */
  template: z.enum(TEXT_TEMPLATE_IDS).optional(),
  /** Full look: font, size (any, 30 %-300 %), weight, colour, glow, outline, position, entrance / exit. */
  look: textStyleSchema.optional(),
});
export type TextOverlay = z.infer<typeof textOverlaySchema>;

/**
 * A scene shown OVER another scene instead of taking its own place in the video (music video storyboard):
 * it comes in `at` seconds into that scene and goes at `until`, fading in / out. An overlay is out of the
 * playing sequence (sceneStarts skips it; the sequence queries leave it out) and is composited onto its
 * scene by the export and the final cut (studio/overlays.ts).
 */
export const OVERLAY_STYLES = ['full', 'pip', 'window', 'split', 'band', 'double', 'vignette'] as const;
export type OverlayStyle = (typeof OVERLAY_STYLES)[number];

export const sceneOverlaySchema = z.strictObject({
  /** The scene it shows over. */
  on: z.uuid(),
  /** When it comes in and goes, in seconds into that scene. */
  at: z.number().min(0).max(60).default(0),
  until: z.number().min(0.3).max(60),
  /** How solid it is (0.05 = barely there, 1 = solid). */
  opacity: z.number().min(0.05).max(1).default(1),
  /** Its background / picture on its own (0 = transparent: a text card shows only its words, 1 = solid). */
  backdrop: z.number().min(0).max(1).default(1),
  /** Transparent background: a text card shows only its words; footage drops its dark background. */
  clear: z.boolean().default(false),
  /** Blur on the scene underneath while it shows (0 = none, 1 = strong). */
  blur: z.number().min(0).max(1).default(0),
  /** Fade in / out, seconds. */
  fade: z.number().min(0).max(2).default(0.3),
  /** Off: kept as an overlay but not shown. */
  enabled: z.boolean().default(true),
  /**
   * How it sits over the scene: full frame, picture-in-picture (a framed inset in a corner), a centred
   * framed window, one half of the screen (split), a cinematic band across the middle, a double exposure
   * (dreamy, screen-like blend) or a soft vignette (an oval that fades into the scene).
   */
  style: z.enum(OVERLAY_STYLES).default('full'),
  /** Picture-in-picture corner (split: left side for tl / bl, right side otherwise). */
  corner: z.enum(['tl', 'tr', 'bl', 'br']).default('tr'),
  /**
   * Dragged on the monitor (picture in picture, window): where its centre sits (0-1 of the frame) and
   * its width (0.12-1 of the frame). Unset: the corner / centre preset and the style's own size.
   */
  x: z.number().min(0).max(1).optional(),
  y: z.number().min(0).max(1).optional(),
  size: z.number().min(0.12).max(1).optional(),
});
export type SceneOverlay = z.infer<typeof sceneOverlaySchema>;

/** The overlay on a scene's saved edits (raw JSON), or null when the scene plays in the sequence. */
export function overlayOf(edits: unknown): SceneOverlay | null {
  const raw = (edits as { overlay?: unknown } | null | undefined)?.overlay;
  if (!raw) return null;
  const parsed = sceneOverlaySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const clipEditsSchema = z.strictObject({
  trimIn: z.number().min(0).max(9).default(0),
  speed: z.number().min(0.5).max(2).default(1),
  reverse: z.boolean().default(false),
  look: z.enum(LOOK_IDS).nullable().default(null),
  adjust: z
    .strictObject({
      brightness: z.number().min(-0.3).max(0.3).default(0),
      contrast: z.number().min(0.7).max(1.4).default(1),
      saturation: z.number().min(0).max(2).default(1),
      warmth: z.number().min(-1).max(1).default(0),
    })
    .default({ brightness: 0, contrast: 1, saturation: 1, warmth: 0 }),
  zoom: z.enum(['none', 'in', 'out']).default('none'),
  texts: z.array(textOverlaySchema).max(8).default([]),
  effects: z.array(effectSchema).max(12).default([]),
  /** The director may place effects from the music on this shot (drum rolls, drops); off once the artist removes one. */
  smartFx: z.boolean().default(true),
  /** Camera moves on this shot (media/camera.ts), composed in order. */
  camera: z.array(cameraMoveSchema).max(16).default([]),
  /** The director may place camera moves from the music on this shot; off once the artist removes one of its moves. */
  smartCamera: z.boolean().default(true),
  /** Shown over another scene instead of in the sequence (see sceneOverlaySchema). */
  overlay: sceneOverlaySchema.nullable().default(null),
});
export type ClipEdits = z.infer<typeof clipEditsSchema>;

export const NO_EDITS: ClipEdits = clipEditsSchema.parse({});

export function parseEdits(value: unknown): ClipEdits {
  const parsed = clipEditsSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : NO_EDITS;
}

/** Seconds of the source the clip needs to fill `length` on screen. */
export const sourceSecondsFor = (edits: ClipEdits, length: number): number => length * edits.speed;

/** The legacy whole-clip zoom as a camera move (the camera engine renders it smoothly). */
function legacyZoom(edits: ClipEdits, length: number): CameraMove[] {
  if (edits.zoom === 'none') return [];
  // 6 % over the clip, as before (push-in reach = 0.03 + 0.12 × amount).
  return [{ id: 'legacy-zoom', move: edits.zoom === 'in' ? 'push-in' : 'pull-out', start: 0, end: Math.max(0.1, length), amount: 0.25, focus: { x: 0.5, y: 0.5 }, direction: 'right', sync: 'free', rate: 0.5 }];
}

/**
 * ffmpeg pieces for one clip. `input` goes before -i (trim-in seek);
 * `early` runs on the source frames (reverse, speed); `late` runs on the
 * conformed frame (camera, grade, adjust, effects). With `camera` given, the
 * clip's camera moves render through the camera engine: write `camera.commands`
 * to `camera.file` before running ffmpeg (the returned `camera` says what to write).
 */
export function clipFilters(
  edits: ClipEdits,
  frame: { width: number; height: number; fps: number; length: number; offset?: number; tag?: string },
  camera?: { file: string; filterPath: string; tag: string; offset?: number },
): { input: string[]; early: string[]; late: string[]; camera: (CameraRender & { file: string }) | null } {
  const input = edits.trimIn > 0 ? ['-ss', edits.trimIn.toFixed(3)] : [];
  const early: string[] = [];
  if (edits.reverse) early.push('reverse');
  if (edits.speed !== 1) early.push(`setpts=PTS/${edits.speed.toFixed(3)}`);

  const late: string[] = [];
  let rendered: (CameraRender & { file: string }) | null = null;
  const moves = [...legacyZoom(edits, frame.length), ...edits.camera];
  if (camera && moves.length) {
    const result = cameraRender(moves, { width: frame.width, height: frame.height, fps: frame.fps, frames: Math.max(1, Math.round(frame.length * frame.fps)), offset: camera.offset ?? 0 }, camera.filterPath, camera.tag);
    if (result) {
      late.push(...result.filters);
      rendered = { ...result, file: camera.file };
    }
  } else if (edits.zoom !== 'none') {
    // No camera file (a caller without the engine): the old gentle 6 % zoompan.
    const frames = Math.max(1, Math.round(frame.length * frame.fps));
    const z = edits.zoom === 'in' ? `1+0.06*on/${frames}` : `1.06-0.06*on/${frames}`;
    late.push(`zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${frame.width}x${frame.height}:fps=${frame.fps}`);
  }
  if (edits.look) late.push(LOOKS[edits.look as Look]);
  const { brightness, contrast, saturation, warmth } = edits.adjust;
  if (brightness !== 0 || contrast !== 1 || saturation !== 1) late.push(`eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}`);
  if (warmth !== 0) {
    const amount = (warmth * 0.08).toFixed(3);
    const cool = (-warmth * 0.08).toFixed(3);
    late.push(`colorbalance=rm=${amount}:rh=${amount}:bm=${cool}:bh=${cool}`);
  }
  late.push(...effectFilters(edits.effects, { ...frame, offset: frame.offset ?? camera?.offset ?? 0 }));
  return { input, early, late, camera: rendered };
}

/**
 * The look a text is drawn with: its own look, else its template's, else the legacy quick settings
 * mapped onto the bundled fonts (the old Arial / Georgia names were never installed on the server,
 * so those texts rendered in a fallback font).
 */
export function overlayLook(text: TextOverlay): TextStyle {
  if (text.look) return text.look;
  if (text.template) return templateStyle(text.template);
  const base = templateStyle('lower-third');
  const font = text.style === 'serif' ? 'playfair' : text.style === 'bold' ? 'anton' : 'inter';
  return {
    ...base,
    font,
    bold: text.style === 'bold',
    uppercase: text.style === 'bold',
    size: text.size === 's' ? 0.55 : text.size === 'l' ? 1.05 : 0.75,
    position: text.position === 'center' ? 'middle' : text.position,
    align: text.position === 'lower-third' ? 'left' : 'center',
    in: 'fade',
    out: 'fade',
    inSec: 0.25,
    outSec: 0.25,
  };
}

/**
 * Writes the clip's texts as an .ass file for the text engine (bundled fonts, animated entrances and
 * exits), timed on the clip's OWN clock: burn it with burnOnClock, so a lead-in or a marker never moves or
 * restarts an animation. Returns false when there is nothing to draw.
 */
export async function writeTextOverlays(edits: ClipEdits, file: string, frame: { width: number; height: number; length: number }): Promise<boolean> {
  const texts = edits.texts.filter((text) => text.end > text.start && text.start < frame.length);
  if (texts.length === 0) return false;
  const looks = texts.map(overlayLook);
  const events = texts.map((text, index) =>
    textEvent({ styleName: `T${index}`, style: looks[index]!, text: text.text, start: text.start, seconds: Math.min(text.end, frame.length) - text.start, frame, layer: index }),
  );
  await writeFile(file, [...assHeader(frame, looks.map((style, index) => ({ name: `T${index}`, style }))), ...events, ''].join('\n'), 'utf8');
  return true;
}

/**
 * Draws an .ass file timed on a clip's own clock inside a chain that started elsewhere: `offset` is the chain
 * time at which the clip's clock reads 0 (negative: the clip was already running). The text engine sees the
 * clip's time, so an animation carries on exactly where it was; the picture's own timing is untouched.
 */
export const burnOnClock = (subtitles: string, offset: number): string =>
  Math.abs(offset) < 0.0005 ? subtitles : `setpts=PTS${offset > 0 ? '-' : '+'}${Math.abs(offset).toFixed(4)}/TB,${subtitles},setpts=PTS${offset > 0 ? '+' : '-'}${Math.abs(offset).toFixed(4)}/TB`;
