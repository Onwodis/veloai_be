/**
 * Scene overlays (music video): a scene or a text card shown OVER another scene instead of taking its own
 * place in the video (edits.overlay, studio/clipEdits.ts sceneOverlaySchema). The export
 * (musicvideo/rangeExport.ts) and the final cut (studio/assemble.ts) composite them onto their scene:
 *
 *   texts      the overlay scene's own texts (a text card's words) join the scene's texts, moved to when the
 *              overlay comes in and cut off when it goes, so they render with every other text
 *   picture    its selected take over the scene from `at` to `until`: opacity, fades in / out, and with
 *              `clear` its dark background drops out (a text card with `clear` shows only its words, so its
 *              background picture is not composited at all)
 *   blur       the scene underneath blurred while the overlay shows (`blur`, 0–1)
 *   style      where and how it sits (overlayBox): full frame; picture-in-picture (a framed inset in a
 *              corner); a centred framed window; one half of the screen; a cinematic band across the
 *              middle (hairlines above and below); a double exposure (its dark parts drop out, colour
 *              muted: a dreamy blend); a soft vignette (an oval that fades into the scene)
 *
 * An overlay that is switched off (`enabled: false`) or whose scene is gone is left out.
 */
import { overlayLook, overlayOf, parseEdits, type ClipEdits, type SceneOverlay } from './clipEdits.js';
import type { TextStyle } from '../media/textfx.js';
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
        edits: skip > 0.001 ? { ...edits, trimIn: Math.min(60, +(edits.trimIn + skip * edits.speed).toFixed(3)), texts: edits.texts.map((text) => ({ ...text, start: Math.max(0, +(text.start - skip).toFixed(3)), end: +(text.end - skip).toFixed(3) })).filter((text) => text.end > 0.05) } : edits,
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

/** Where a text's centre sits on the frame (0-1): its dragged spot, else its row. */
function textCentre(look: TextStyle): { x: number; y: number } {
  if (look.x !== undefined && look.y !== undefined) return { x: look.x, y: look.y };
  return { x: 0.5, y: look.position === 'top' ? 0.12 : look.position === 'middle' ? 0.5 : look.position === 'lower-third' ? 0.76 : 0.9 };
}

/**
 * The scene's edits with its overlays' texts added (moved to when each comes in, cut off when it goes).
 * An overlay shown as an inset or a window keeps its words inside its box: each text's place and size
 * are mapped into the box (as the monitor draws them).
 */
export function withOverlayTexts(edits: ClipEdits, overlays: readonly OverlayClip[], sceneLength: number): ClipEdits {
  const added = overlays.flatMap((clip) => {
    const window = overlayWindow(clip.overlay, sceneLength);
    if (!window) return [];
    const boxed = clip.overlay.style === 'pip' || clip.overlay.style === 'window';
    const frame = { width: 1920, height: 1080 };
    const box = boxed ? overlayBox(clip, frame) : null;
    return clip.edits.texts
      .map((text) => {
        const moved = { ...text, id: `ov-${clip.sceneId.slice(0, 8)}-${text.id}`.slice(0, 40), start: +(text.start + window.at).toFixed(3), end: +Math.min(text.end + window.at, window.until).toFixed(3) };
        if (!box) return moved;
        const look = overlayLook(text);
        const centre = textCentre(look);
        const left = (box.x + box.border) / frame.width;
        const top = (box.y + box.border) / frame.height;
        const width = box.width / frame.width;
        const height = box.height / frame.height;
        return { ...moved, look: { ...look, x: +(left + centre.x * width).toFixed(4), y: +(top + centre.y * height).toFixed(4), size: Math.max(0.3, +(look.size * width).toFixed(3)) } };
      })
      .filter((text) => text.end - text.start >= 0.1);
  });
  return added.length ? { ...edits, texts: [...edits.texts, ...added] } : edits;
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

/** Input options for an overlay's take: from its trim-in, just the seconds it shows. */
export function overlayInput(clip: OverlayClip, file: string, sceneLength: number): string[] {
  const window = overlayWindow(clip.overlay, sceneLength);
  const seconds = window ? window.until - window.at : 0.5;
  return ['-ss', clip.edits.trimIn.toFixed(3), '-t', (seconds * clip.edits.speed + 0.3).toFixed(3), '-i', file];
}

/**
 * Filter-graph lines that put the overlays over `base` and write `out`. `inputs[i]` is the overlay's input
 * label (e.g. "[3:v]") or null (texts only); `offset` turns scene time into the chain's time (the chain starts
 * before the scene when a transition leads into it, or later when a marker cut its head off).
 */
export function overlayGraph(
  base: string,
  out: string,
  clips: readonly OverlayClip[],
  inputs: readonly (string | null)[],
  frame: { width: number; height: number; fps: number },
  sceneLength: number,
  offset: number,
  tag: string,
): string[] {
  const graph: string[] = [];
  let current = base;
  let step = 0;
  const next = (): string => `[${tag}o${step++}]`;
  clips.forEach((clip, index) => {
    const window = overlayWindow(clip.overlay, sceneLength);
    if (!window) return;
    const at = Math.max(0, window.at + offset);
    const until = Math.max(at + 0.1, window.until + offset);
    const enable = `enable='between(t,${at.toFixed(3)},${until.toFixed(3)})'`;
    // The scene underneath, blurred while the overlay shows.
    if (clip.overlay.blur > 0.01) {
      const sigma = (2 + clip.overlay.blur * 28).toFixed(1);
      const [a, b, blurred, merged] = [next(), next(), next(), next()];
      graph.push(`${current}split${a}${b}`, `${b}gblur=sigma=${sigma}${blurred}`, `${a}${blurred}overlay=${enable}${merged}`);
      current = merged;
    }
    const input = inputs[index];
    if (!input || !overlayHasPicture(clip)) return;
    const length = until - at;
    const fade = Math.min(clip.overlay.fade, length / 2);
    const picture = next();
    const box = overlayBox(clip, frame);
    const style = clip.overlay.style;
    graph.push(
      `${input}` +
        [
          ...(clip.edits.speed !== 1 ? [`setpts=PTS/${clip.edits.speed.toFixed(3)}`] : []),
          `scale=${box.width}:${box.height}:force_original_aspect_ratio=increase:flags=lanczos`,
          `crop=${box.width}:${box.height}`,
          'setsar=1',
          `fps=${frame.fps}`,
          // Double exposure: colour muted, a little lifted; vignette: the edges fall to black (keyed out below).
          ...(style === 'double' ? ['hue=s=0.55', 'eq=contrast=1.08'] : []),
          ...(style === 'vignette' ? ['vignette=angle=PI/3.2'] : []),
          'format=rgba',
          // Transparent background: the dark ground drops out, what is lit stays (double exposure: much more of it).
          ...(style === 'double' ? ['colorkey=0x000000:0.34:0.3'] : style === 'vignette' ? ['colorkey=0x000000:0.12:0.28'] : clip.overlay.clear ? ['colorkey=0x000000:0.16:0.12'] : []),
          // A fine light frame round an inset / window, hairlines above and below a band.
          ...(box.border ? [box.band ? `pad=${box.width}:${box.height + 2 * box.border}:0:${box.border}:color=white@0.82` : `pad=${box.width + 2 * box.border}:${box.height + 2 * box.border}:${box.border}:${box.border}:color=white@0.88`] : []),
          // Its picture's own see-through (the background) times the overlay's opacity.
          ...(clip.overlay.opacity * clip.overlay.backdrop < 0.999 ? [`colorchannelmixer=aa=${(clip.overlay.opacity * clip.overlay.backdrop).toFixed(3)}`] : []),
          // Fades only where the overlay really comes in / goes (not where it crosses a cut).
          ...(fade > 0.02 && clip.edges.in ? [`fade=t=in:st=0:d=${fade.toFixed(3)}:alpha=1`] : []),
          ...(fade > 0.02 && clip.edges.out ? [`fade=t=out:st=${Math.max(0, length - fade).toFixed(3)}:d=${fade.toFixed(3)}:alpha=1`] : []),
          `trim=duration=${length.toFixed(3)}`,
          `setpts=PTS-STARTPTS+${at.toFixed(3)}/TB`,
        ].join(',') +
        picture,
    );
    const merged = next();
    graph.push(`${current}${picture}overlay=x=${box.x}:y=${box.y}:eof_action=pass:format=auto:${enable}${merged}`);
    current = merged;
  });
  graph.push(`${current}format=yuv420p,setsar=1${out}`);
  return graph;
}
