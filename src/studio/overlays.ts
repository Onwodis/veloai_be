/**
 * Scene overlays (music video): a scene or a text card shown OVER another scene instead of taking its own
 * place in the video (edits.overlay, studio/clipEdits.ts sceneOverlaySchema). The export
 * (musicvideo/rangeExport.ts) and the final cut (studio/assemble.ts) composite them onto their scene:
 *
 *   texts      the overlay scene's own texts (a text card's words) on their own transparent layer, inside the
 *              overlay's box, with its opacity and fades, animated on the overlay's OWN clock: an overlay that
 *              runs over a cut carries its animation on (it never starts again in the next scene)
 *   picture    its selected take over the scene from `at` to `until`: opacity, fades in / out, its own look and
 *              effects, held on its last frame when it is shorter than the overlay, and with `clear` screened
 *              over the scene (a text card with `clear` shows only its words: no background at all)
 *   blur       the scene underneath blurred while the overlay shows (`blur`, 0–1), fading with it
 *   style      where and how it sits (overlayBox): full frame; picture-in-picture (a framed inset in a
 *              corner); a centred framed window; one half of the screen; a cinematic band across the
 *              middle (hairlines above and below); a double exposure (its dark parts drop out, colour
 *              muted: a dreamy blend); a soft vignette (an oval that fades into the scene)
 *
 * The same picture as the monitor draws (fe storyboard/SceneOverlays.tsx OverlayLayers): change both together.
 *
 * An overlay that is switched off (`enabled: false`) or whose scene is gone is left out.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canBurnSubtitles, filterPath, subtitlesFilter } from '../media/ffmpeg.js';
import { burnOnClock, clipFilters, overlayOf, parseEdits, writeTextOverlays, type ClipEdits, type SceneOverlay } from './clipEdits.js';
import { sql } from './sql.js';

/** A text card's take engine (musicvideo/textCard.ts CARD_ENGINE; not imported: that module pulls in the studio service). */
const CARD_ENGINE = 'text card';

export interface OverlayClip {
  sceneId: string;
  position: number;
  overlay: SceneOverlay;
  /** The overlay scene's own edits (its trim-in, speed and texts). */
  edits: ClipEdits;
  /** Its selected, finished take (null: nothing to composite but its texts). */
  takeKey: string | null;
  /** A text card (its picture is just a background). */
  card: boolean;
  /** Seconds into the overlay where this piece starts (an overlay over a cut is one piece per scene), and how long the whole overlay runs. */
  skip: number;
  total: number;
  /** This piece starts / ends where the overlay itself comes in / goes (only there does it fade). */
  edges: { in: boolean; out: boolean };
}

/**
 * Every switched-on overlay in the project, cut into a piece per scene it covers, by that scene.
 * An overlay starts `at` seconds into the scene it is placed on and runs `until − at` seconds, past
 * that scene's end into the next ones when it is longer: each piece continues the overlay's own video
 * and texts from where the previous piece stopped (timed on the storyboard, scene after scene).
 */
export async function overlaysByTarget(projectId: string): Promise<Map<string, OverlayClip[]>> {
  const [rows, sequence] = await Promise.all([
    sql<{ id: string; position: number; edits: unknown; videoKey: string | null; takeStatus: string | null; engine: string | null }[]>`
      SELECT s.id, s.position, s.edits, t.video_key, t.status AS take_status, t.engine
      FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id
      WHERE s.project_id = ${projectId} AND COALESCE(s.edits -> 'overlay', 'null'::jsonb) <> 'null'::jsonb
      ORDER BY s.position`,
    sql<{ id: string; durationSec: string | number }[]>`
      SELECT id, duration_sec FROM studio_scenes WHERE project_id = ${projectId} AND COALESCE(edits -> 'overlay', 'null'::jsonb) = 'null'::jsonb ORDER BY position`,
  ]);
  const byTarget = new Map<string, OverlayClip[]>();
  if (!rows.length) return byTarget;
  // The storyboard: where each scene starts and how long it lasts.
  let clock = 0;
  const spans = sequence.map((scene) => {
    const span = { id: scene.id, start: clock, length: Number(scene.durationSec) };
    clock += span.length;
    return span;
  });
  for (const row of rows) {
    const overlay = overlayOf(row.edits);
    if (!overlay?.enabled || overlay.until - overlay.at < 0.2) continue;
    const anchor = spans.find((span) => span.id === overlay.on);
    if (!anchor) continue;
    const from = anchor.start + overlay.at;
    const to = anchor.start + overlay.until;
    const edits = parseEdits(row.edits);
    for (const span of spans) {
      const at = Math.max(0, from - span.start);
      const until = Math.min(span.length, to - span.start);
      if (until - at < 0.1) continue;
      // How far into the overlay this piece starts: its video and texts continue from there.
      const skip = Math.max(0, span.start + at - from);
      const piece: OverlayClip = {
        sceneId: row.id,
        position: row.position,
        overlay: { ...overlay, on: span.id, at: +at.toFixed(3), until: +until.toFixed(3) },
        edits,
        skip: +skip.toFixed(3),
        total: +(to - from).toFixed(3),
        takeKey: row.takeStatus === 'READY' && row.videoKey ? row.videoKey : null,
        card: row.engine === CARD_ENGINE,
        edges: { in: Math.abs(span.start + at - from) < 0.01, out: Math.abs(span.start + until - to) < 0.01 },
      };
      byTarget.set(span.id, [...(byTarget.get(span.id) ?? []), piece]);
    }
  }
  return byTarget;
}

/** The overlay's window on its scene, cut to the scene's length (null: nothing left of it). */
export function overlayWindow(overlay: SceneOverlay, sceneLength: number): { at: number; until: number } | null {
  const at = Math.max(0, Math.min(overlay.at, sceneLength));
  const until = Math.max(at, Math.min(overlay.until, sceneLength));
  return until - at >= 0.2 ? { at, until } : null;
}

/** True when the overlay's picture is composited (a text card with a clear or fully transparent background only adds its words). */
export const overlayHasPicture = (clip: OverlayClip): boolean => Boolean(clip.takeKey) && clip.overlay.backdrop > 0.02 && !(clip.card && clip.overlay.clear);

/** Where the overlay's picture sits on the frame (even sizes, as the encoders need) and its frame line. */
export function overlayBox(clip: OverlayClip, frame: { width: number; height: number }): { width: number; height: number; x: number; y: number; border: number; band: boolean } {
  const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);
  const { width: W, height: H } = frame;
  const border = Math.max(2, Math.round(Math.min(W, H) / 270));
  const corner = clip.overlay.corner;
  // Moved / resized on the monitor: its centre and width, kept inside the frame.
  const { x: cx, y: cy, size } = clip.overlay;
  if ((clip.overlay.style === 'pip' || clip.overlay.style === 'window') && (cx !== undefined || size !== undefined)) {
    const scale = size ?? (clip.overlay.style === 'pip' ? 0.34 : 0.62);
    const width = even(W * scale);
    const height = even(H * scale);
    const left = Math.round((cx ?? 0.5) * W - width / 2) - border;
    const top = Math.round((cy ?? 0.5) * H - height / 2) - border;
    return { width, height, x: Math.max(0, Math.min(W - width - 2 * border, left)), y: Math.max(0, Math.min(H - height - 2 * border, top)), border, band: false };
  }
  switch (clip.overlay.style) {
    case 'pip': {
      const width = even(W * 0.34);
      const height = even(H * 0.34);
      const margin = Math.round(Math.min(W, H) * 0.045);
      return { width, height, x: corner.endsWith('l') ? margin : W - width - margin - 2 * border, y: corner.startsWith('t') ? margin : H - height - margin - 2 * border, border, band: false };
    }
    case 'window': {
      const width = even(W * 0.62);
      const height = even(H * 0.62);
      return { width, height, x: Math.round((W - width) / 2) - border, y: Math.round((H - height) / 2) - border, border, band: false };
    }
    case 'split':
      return { width: even(W / 2), height: even(H), x: corner.endsWith('l') ? 0 : W - even(W / 2), y: 0, border: 0, band: false };
    case 'band': {
      const height = even(H * 0.42);
      return { width: even(W), height, x: 0, y: Math.round((H - height) / 2) - border, border, band: true };
    }
    default:
      return { width: even(W), height: even(H), x: 0, y: 0, border: 0, band: false };
  }
}

/**
 * When a piece shows on its scene's render, in the chain's time (`offset` turns scene time into it: the chain
 * starts before the scene when a transition leads into it, or later when a marker cut its head off), and how
 * far into the overlay it is there. Where the overlay runs on over the cut it covers the transition too, so it
 * never blinks off between two scenes.
 */
export function overlayTiming(clip: OverlayClip, sceneLength: number, offset: number, chainLength: number): { from: number; to: number; local: number } | null {
  const window = overlayWindow(clip.overlay, sceneLength);
  if (!window) return null;
  let from = clip.edges.in ? window.at + offset : 0;
  let local = clip.skip + (from - (window.at + offset));
  if (local < 0) {
    from -= local;
    local = 0;
  }
  if (from < 0) {
    local -= from;
    from = 0;
  }
  const to = Math.min(chainLength, clip.edges.out ? window.until + offset : chainLength);
  return to - from >= 0.05 ? { from, to, local } : null;
}

/** An overlay ready for the graph: when it shows, its take's input label and its words' .ass file (either can be missing). */
export interface OverlayLayer {
  clip: OverlayClip;
  timing: { from: number; to: number; local: number };
  input: string | null;
  texts: string | null;
  /** The picture's camera commands file (its camera moves), when it has any. */
  camera?: string | undefined;
}

/** Input options for an overlay's take: from where the piece is into it, just the seconds it shows. */
export function overlayInput(clip: OverlayClip, timing: OverlayLayer['timing'], file: string, available: number): string[] {
  // Past its end it holds its last frame (as the monitor does): always at least a frame to hold.
  const start = Math.max(0, Math.min(clip.edits.trimIn + timing.local * clip.edits.speed, available - 0.15));
  return ['-ss', start.toFixed(3), '-t', ((timing.to - timing.from) * clip.edits.speed + 0.3).toFixed(3), '-i', file];
}

/**
 * Prepares a scene's overlays: their words written for the text engine, their inputs listed. `takes[k]` is the
 * downloaded take (with its length) or null; inputs are numbered from `firstInput`.
 */
export async function prepareOverlays(
  clips: readonly OverlayClip[],
  takes: readonly ({ file: string; seconds: number } | null)[],
  at: { workDir: string; tag: string; frame: { width: number; height: number; fps: number }; sceneLength: number; offset: number; chainLength: number; firstInput: number },
): Promise<{ inputs: string[]; layers: OverlayLayer[] }> {
  const inputs: string[] = [];
  const layers: OverlayLayer[] = [];
  let next = at.firstInput;
  for (const [k, clip] of clips.entries()) {
    const timing = overlayTiming(clip, at.sceneLength, at.offset, at.chainLength);
    if (!timing) continue;
    const take = overlayHasPicture(clip) ? takes[k] : null;
    const box = overlayBox(clip, at.frame);
    const words = textFrame(clip, at.frame);
    const file = join(at.workDir, `overlay-${at.tag}-${k}.ass`);
    const written = (await writeTextOverlays(clip.edits, file, { width: words.width, height: words.height, length: clip.total })) && (await canBurnSubtitles(file).catch(() => false));
    const layer: OverlayLayer = { clip, timing, input: take ? `[${next}:v]` : null, texts: written ? file : null };
    if (take) {
      inputs.push(...overlayInput(clip, timing, take.file, take.seconds));
      next += 1;
      const camera = join(at.workDir, `overlay-${at.tag}-${k}.cmd`);
      const pieces = clipFilters(clip.edits, { ...pictureFrame(box, at.frame.fps, timing), tag: `${at.tag}x${k}` }, { file: camera, filterPath: filterPath(camera), tag: `cam${at.tag}x${k}`, offset: -timing.local });
      if (pieces.camera) {
        await writeFile(camera, pieces.camera.commands, 'utf8');
        layer.camera = camera;
      }
    }
    if (layer.input || layer.texts || clip.overlay.blur > 0.01) layers.push(layer);
  }
  return { inputs, layers };
}

const boxed = (clip: OverlayClip): boolean => clip.overlay.style === 'pip' || clip.overlay.style === 'window';
const pictureFrame = (box: { width: number; height: number }, fps: number, timing: OverlayLayer['timing']): { width: number; height: number; fps: number; length: number } => ({ width: box.width, height: box.height, fps, length: timing.to - timing.from });
/** The frame an overlay's words are laid out in: its box (inset, window), else the whole picture. */
function textFrame(clip: OverlayClip, frame: { width: number; height: number }): { width: number; height: number; x: number; y: number } {
  if (!boxed(clip)) return { width: frame.width, height: frame.height, x: 0, y: 0 };
  const box = overlayBox(clip, frame);
  return { width: box.width, height: box.height, x: box.x + box.border, y: box.y + box.border };
}

/** Filter-graph lines that put the overlays over `base` and write `out`. */
export function overlayGraph(base: string, out: string, layers: readonly OverlayLayer[], frame: { width: number; height: number; fps: number }, tag: string): string[] {
  const graph: string[] = [];
  let current = base;
  let step = 0;
  const next = (): string => `[${tag}o${step++}]`;
  layers.forEach(({ clip, timing, input, texts, camera }, index) => {
    const { from, to, local } = timing;
    const length = to - from;
    const enable = `enable='between(t,${from.toFixed(3)},${to.toFixed(3)})'`;
    const fade = Math.min(clip.overlay.fade, length / 2);
    const fadeIn = fade > 0.02 && clip.edges.in && local < 0.01;
    const fadeOut = fade > 0.02 && clip.edges.out;
    /** Fades only where the overlay really comes in / goes (not where it crosses a cut); `start` = the layer's own time when it comes in. */
    const fades = (start: number, alpha: boolean): string[] => [
      ...(fadeIn ? [`fade=t=in:st=${start.toFixed(3)}:d=${fade.toFixed(3)}${alpha ? ':alpha=1' : ''}`] : []),
      ...(fadeOut ? [`fade=t=out:st=${(start + length - fade).toFixed(3)}:d=${fade.toFixed(3)}${alpha ? ':alpha=1' : ''}`] : []),
    ];
    // The scene underneath, blurred while the overlay shows (softening in and out with it).
    if (clip.overlay.blur > 0.01) {
      const sigma = ((2 + clip.overlay.blur * 28) * (Math.min(frame.width, frame.height) / 1080)).toFixed(1);
      const [a, b, blurred, merged] = [next(), next(), next(), next()];
      graph.push(`${current}split${a}${b}`, `${b}gblur=sigma=${sigma},format=yuva420p${fades(from, true).map((item) => `,${item}`).join('')}${blurred}`, `${a}${blurred}overlay=${enable}${merged}`);
      current = merged;
    }
    const style = clip.overlay.style;
    if (input && overlayHasPicture(clip)) {
      const box = overlayBox(clip, frame);
      const look = clipFilters(clip.edits, { ...pictureFrame(box, frame.fps, timing), offset: -local, tag: `${tag}x${index}` }, camera ? { file: camera, filterPath: filterPath(camera), tag: `cam${tag}x${index}`, offset: -local } : undefined);
      // Screened over the scene: what is lit stays, the dark drops out (a double exposure, or footage with a transparent background).
      const screened = style === 'double' || clip.overlay.clear;
      const opacity = clip.overlay.opacity * clip.overlay.backdrop;
      const picture = next();
      const prepared = [
        ...look.early,
        `scale=${box.width}:${box.height}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${box.width}:${box.height}`,
        'setsar=1',
        `fps=${frame.fps}`,
        // Shorter than the overlay: its last frame is held (a text card's background stays to the end).
        `tpad=stop_mode=clone:stop_duration=${length.toFixed(3)}`,
        `trim=duration=${length.toFixed(3)}`,
        'setpts=PTS-STARTPTS',
        ...look.late,
        // Double exposure: colour muted, a little lifted.
        ...(style === 'double' ? ['eq=saturation=0.55:contrast=1.08'] : []),
      ];
      // A fine light frame round an inset / window, hairlines above and below a band.
      const border = box.border ? [box.band ? `pad=${box.width}:${box.height + 2 * box.border}:0:${box.border}:color=white@0.82` : `pad=${box.width + 2 * box.border}:${box.height + 2 * box.border}:${box.border}:${box.border}:color=white@0.88`] : [];
      const merged = next();
      if (screened) {
        const under = next();
        graph.push(
          `${input}${[...prepared, 'format=gbrp', ...border, ...(opacity < 0.999 ? [`colorchannelmixer=rr=${opacity.toFixed(3)}:gg=${opacity.toFixed(3)}:bb=${opacity.toFixed(3)}`] : []), ...fades(0, false), `pad=${frame.width}:${frame.height}:${box.x}:${box.y}:color=black`, `setpts=PTS+${from.toFixed(3)}/TB`].join(',')}${picture}`,
          `${current}format=gbrp${under}`,
          `${under}${picture}blend=all_mode=screen:eof_action=pass:${enable}${merged}`,
        );
      } else {
        const tail = [...border, ...(opacity < 0.999 ? [`colorchannelmixer=aa=${opacity.toFixed(3)}`] : []), ...fades(0, true), `setpts=PTS+${from.toFixed(3)}/TB`].join(',');
        if (style === 'vignette') {
          // An oval that melts into the scene (the monitor's mask: solid to 42 % of the way out, gone at 74 %), drawn once and held.
          const [plain, mask] = [next(), next()];
          const far = `hypot((X-W/2)/(W/sqrt(2)),(Y-H/2)/(H/sqrt(2)))`;
          graph.push(
            `${input}${prepared.join(',')},format=rgba${plain}`,
            `color=c=black:s=${box.width}x${box.height}:r=${frame.fps}:d=${(1 / frame.fps).toFixed(5)},format=gray,geq=lum='255*clip((0.74-${far})/0.32,0,1)',loop=loop=-1:size=1:start=0,setpts=N/(${frame.fps}*TB),trim=duration=${length.toFixed(3)}${mask}`,
            `${plain}${mask}alphamerge,${tail}${picture}`,
          );
        } else graph.push(`${input}${prepared.join(',')},format=rgba,${tail}${picture}`);
        graph.push(`${current}${picture}overlay=x=${box.x}:y=${box.y}:eof_action=pass:format=auto:${enable}${merged}`);
      }
      current = merged;
    }
    if (texts) {
      // Its words on a transparent layer the size of its box: sharp, with the overlay's opacity and fades, clipped to the box.
      const words = textFrame(clip, frame);
      const [layer, merged] = [next(), next()];
      graph.push(
        `color=c=black@0.0:s=${words.width}x${words.height}:r=${frame.fps}:d=${length.toFixed(3)},format=rgba,` +
          [
            burnOnClock(`${subtitlesFilter(texts)}:alpha=1`, -local),
            // The text engine leaves colours multiplied by their own alpha: put back, or every edge would darken.
            'format=gbrap',
            'unpremultiply=inplace=1',
            ...(clip.overlay.opacity < 0.999 ? [`colorchannelmixer=aa=${clip.overlay.opacity.toFixed(3)}`] : []),
            ...fades(0, true),
            'format=rgba',
            `setpts=PTS+${from.toFixed(3)}/TB`,
          ].join(',') +
          layer,
        `${current}${layer}overlay=x=${words.x}:y=${words.y}:eof_action=pass:format=auto:${enable}${merged}`,
      );
      current = merged;
    }
  });
  graph.push(`${current}format=yuv420p,setsar=1${out}`);
  return graph;
}
