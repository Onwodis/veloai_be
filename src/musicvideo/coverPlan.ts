/**
 * Where the real footage runs out, and what fills the time instead (pure: no database).
 *
 * A scene longer than the footage behind it used to loop in the preview and freeze on its last frame in the
 * export. It happens when an edit earlier in the song moves a lip-synced scene off the words it was filmed
 * for: the footage is slid back onto its words, and it then ends before the scene does. An editor never
 * stretches a shot: they cut away. So, cheapest first:
 *
 *   borrow   the next shot has unused footage in front (or, when nobody sings in it, at its end): it comes in
 *            earlier. Already paid for, and it stays on its words. Free.
 *   grow     the next scene is not filmed yet and only a little time is missing: it is filmed that much longer.
 *   cover    the scene ends where its footage ends (on a beat when one is near) and a new, empty scene card
 *            takes the rest of the time, with its own moment to write and film.
 *
 * The song never moves: every other scene keeps its place, so nobody's lips go off their words.
 */

/** The shortest and longest a scene may be on the timeline. */
export const SCENE_MIN = 1;
export const SCENE_MAX = 10;
/** A last frame held this long is not seen as a freeze. */
export const HOLD = 0.3;
/** The shortest extra moment worth filming. */
export const COVER_MIN = 1.5;
/** Longer gaps become several moments. */
export const COVER_MAX = 8;
/** Frames left unused at the end of a take (encoders round the length). */
const TAIL = 0.04;
/** A cut moves this much earlier, at most, to land on a beat. */
const BEAT_REACH = 0.5;

export interface CoverScene {
  id: string;
  lengthSec: number;
  trimIn: number;
  speed: number;
  /** Length of the picked take's file; null while the scene has no finished video. */
  takeSec: number | null;
  /** The take sings: its footage must stay on its words. */
  sung: boolean;
  /** Approved as final: its picture is never changed for a neighbour. */
  locked: boolean;
}

export interface CoverPlan {
  /** New length and trim-in of the scenes that change. */
  changes: { id: string; lengthSec: number; trimIn: number }[];
  /** New cards: how long, after which scene, and where they start on the video. */
  covers: { afterId: string; seconds: number; at: number }[];
  /** Scenes (by index) that run out, and how it is solved. */
  short: { index: number; id: string; missing: number; by: 'borrow' | 'grow' | 'cover' | 'refilm' }[];
}

const cents = (value: number): number => Math.round(value * 100) / 100;
/** Seconds a scene can really play from its trim-in. */
export const playable = (scene: Pick<CoverScene, 'takeSec' | 'trimIn' | 'speed'>): number =>
  scene.takeSec === null ? Infinity : Math.max(0, Math.floor(((scene.takeSec - TAIL - scene.trimIn) / scene.speed) * 100) / 100);

/** `beats`: seconds on the video's timeline. */
export function planCover(input: readonly CoverScene[], beats: readonly number[] = []): CoverPlan {
  const scenes = input.map((scene) => ({ ...scene }));
  const plan: CoverPlan = { changes: [], covers: [], short: [] };
  let at = 0;
  for (let index = 0; index < scenes.length; index += 1) {
    const scene = scenes[index]!;
    const planned = scene.lengthSec;
    const real = playable(scene);
    const missing = cents(planned - real);
    if (missing > HOLD) {
      const next = scenes[index + 1];
      if (real < SCENE_MIN) {
        // Nothing usable is left of it here: a cutaway would not save it, it has to be filmed for this place.
        plan.short.push({ index, id: scene.id, missing, by: 'refilm' });
      } else if (next && !next.locked && cents(next.lengthSec + missing) <= SCENE_MAX && canGive(next, missing)) {
        const front = next.takeSec === null ? 0 : Math.min(missing, next.trimIn / next.speed);
        next.trimIn = Math.max(0, +(next.trimIn - front * next.speed).toFixed(3));
        next.lengthSec = cents(next.lengthSec + missing);
        scene.lengthSec = real;
        plan.short.push({ index, id: scene.id, missing, by: next.takeSec === null ? 'grow' : 'borrow' });
      } else {
        let end = real;
        const beat = beats.filter((time) => time <= at + real + 0.001 && time >= at + real - BEAT_REACH && time - at >= SCENE_MIN).at(-1);
        if (beat !== undefined) end = cents(beat - at);
        // Too short to be worth filming: the cutaway comes in a little earlier.
        if (planned - end < COVER_MIN) end = Math.max(SCENE_MIN, cents(planned - COVER_MIN));
        const gap = cents(planned - end);
        scene.lengthSec = end;
        const pieces = Math.max(1, Math.ceil(gap / COVER_MAX));
        let from = at + end;
        for (let piece = 0; piece < pieces; piece += 1) {
          const seconds = piece === pieces - 1 ? cents(at + planned - from) : cents(gap / pieces);
          plan.covers.push({ afterId: scene.id, seconds, at: cents(from) });
          from += seconds;
        }
        plan.short.push({ index, id: scene.id, missing, by: 'cover' });
      }
    }
    // Where this scene starts never moved, except when the one before gave it time (counted there).
    at = cents(at + scene.lengthSec + plan.covers.filter((cover) => cover.afterId === scene.id).reduce((sum, cover) => sum + cover.seconds, 0));
  }
  scenes.forEach((scene, index) => {
    const before = input[index]!;
    if (scene.lengthSec !== before.lengthSec || scene.trimIn !== before.trimIn) plan.changes.push({ id: scene.id, lengthSec: scene.lengthSec, trimIn: scene.trimIn });
  });
  return plan;
}

/** Can the next scene come in `seconds` earlier without stretching anything? */
function canGive(next: CoverScene, seconds: number): boolean {
  // Not filmed yet: a little longer is fine, more than that would be the same drag again.
  if (next.takeSec === null) return seconds < COVER_MIN;
  const front = next.trimIn / next.speed;
  if (front >= seconds - 0.005) return true;
  return !next.sung && front + (playable(next) - next.lengthSec) >= seconds;
}
