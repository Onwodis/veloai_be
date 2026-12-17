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
 *
 * An overlay that is switched off (`enabled: false`) or whose scene is gone is left out.
 */
import { overlayOf, parseEdits, type ClipEdits, type SceneOverlay } from './clipEdits.js';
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
}

/** Every switched-on overlay in the project, by the scene it shows over. */
export async function overlaysByTarget(projectId: string): Promise<Map<string, OverlayClip[]>> {
  const rows = await sql<{ id: string; position: number; edits: unknown; videoKey: string | null; takeStatus: string | null; engine: string | null }[]>`
    SELECT s.id, s.position, s.edits, t.video_key, t.status AS take_status, t.engine
    FROM studio_scenes s LEFT JOIN studio_takes t ON t.id = s.selected_take_id
    WHERE s.project_id = ${projectId} AND COALESCE(s.edits -> 'overlay', 'null'::jsonb) <> 'null'::jsonb
    ORDER BY s.position`;
  const byTarget = new Map<string, OverlayClip[]>();
  for (const row of rows) {
    const overlay = overlayOf(row.edits);
    if (!overlay?.enabled || overlay.until - overlay.at < 0.2) continue;
    const clip: OverlayClip = {
      sceneId: row.id,
      position: row.position,
      overlay,
      edits: parseEdits(row.edits),
      takeKey: row.takeStatus === 'READY' && row.videoKey ? row.videoKey : null,
      card: row.engine === CARD_ENGINE,
    };
    byTarget.set(overlay.on, [...(byTarget.get(overlay.on) ?? []), clip]);
  }
  return byTarget;
}

/** The overlay's window on its scene, cut to the scene's length (null: nothing left of it). */
export function overlayWindow(overlay: SceneOverlay, sceneLength: number): { at: number; until: number } | null {
  const at = Math.max(0, Math.min(overlay.at, sceneLength));
  const until = Math.max(at, Math.min(overlay.until, sceneLength));
  return until - at >= 0.2 ? { at, until } : null;
}

/** The scene's edits with its overlays' texts added (moved to when each comes in, cut off when it goes). */
export function withOverlayTexts(edits: ClipEdits, overlays: readonly OverlayClip[], sceneLength: number): ClipEdits {
  const added = overlays.flatMap((clip) => {
    const window = overlayWindow(clip.overlay, sceneLength);
    if (!window) return [];
    return clip.edits.texts
      .map((text) => ({ ...text, id: `ov-${clip.sceneId.slice(0, 8)}-${text.id}`.slice(0, 40), start: +(text.start + window.at).toFixed(3), end: +Math.min(text.end + window.at, window.until).toFixed(3) }))
      .filter((text) => text.end - text.start >= 0.1);
  });
  return added.length ? { ...edits, texts: [...edits.texts, ...added] } : edits;
}

/** True when the overlay's picture is composited (a clear text card only adds its words). */
export const overlayHasPicture = (clip: OverlayClip): boolean => Boolean(clip.takeKey) && !(clip.card && clip.overlay.clear);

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
    graph.push(
      `${input}` +
        [
          ...(clip.edits.speed !== 1 ? [`setpts=PTS/${clip.edits.speed.toFixed(3)}`] : []),
          `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase:flags=lanczos`,
          `crop=${frame.width}:${frame.height}`,
          'setsar=1',
          `fps=${frame.fps}`,
          'format=rgba',
          // Transparent background: the dark ground drops out, what is lit stays.
          ...(clip.overlay.clear ? ['colorkey=0x000000:0.16:0.12'] : []),
          ...(clip.overlay.opacity < 0.999 ? [`colorchannelmixer=aa=${clip.overlay.opacity.toFixed(3)}`] : []),
          ...(fade > 0.02 ? [`fade=t=in:st=0:d=${fade.toFixed(3)}:alpha=1`, `fade=t=out:st=${Math.max(0, length - fade).toFixed(3)}:d=${fade.toFixed(3)}:alpha=1`] : []),
          `trim=duration=${length.toFixed(3)}`,
          `setpts=PTS-STARTPTS+${at.toFixed(3)}/TB`,
        ].join(',') +
        picture,
    );
    const merged = next();
    graph.push(`${current}${picture}overlay=eof_action=pass:format=auto:${enable}${merged}`);
    current = merged;
  });
  graph.push(`${current}format=yuv420p,setsar=1${out}`);
  return graph;
}
