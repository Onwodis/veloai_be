/**
 * The camera library: professional camera moves done in post on a finished shot, timed to the song.
 * KEEP IN SYNC with fe/src/utils/camera.ts (the same maths drives the timeline preview).
 *
 *   push-in      a slow dolly in toward the focus point (holds where it arrives)
 *   pull-out     a slow dolly back out from the focus point
 *   rush-in      the camera rushes at the subject, accelerating, landing on the beat with a small settle
 *   rush-out     starts close and blasts back out on the beat, decelerating
 *   wind-up      starts close, eases back FARTHER (the wind-up), then rushes in on the main character
 *                and lands on the beat: the "pull back, then charge" move of big performance videos
 *   close        a punch-in close-up: jumps to a tight frame on the beat, creeps, jumps back (an edit)
 *   crash-zoom   a 70s crash zoom: snaps in fast with motion blur, holds, snaps back out at the end
 *   snap-zoom    the frame punches in on every kick (or beat) and decays: the camera hit by the drum
 *   shake-hit    a camera knock on every hit: a short decaying shake and roll
 *   drift        a hand-held operator: slow, layered float and a breathing roll
 *   dutch-roll   rolls into a dutch angle and holds it (tension, unease, swagger)
 *   pan          a pan / tilt across the frame (left, right, up, down): reveals and follows
 *   orbit        an arc around the subject: travel + a roll into the turn + a gentle push
 *   breathe      a slow zoom in and out once per bar: the frame breathes with the groove
 *   rack-focus   the lens pulls from soft to sharp on the subject
 *
 * How it renders: the camera path is worked out here for EVERY output frame (moves compose: each one
 * zooms about its own focus point, pans in its own view, rolls), then fed to ffmpeg through a sendcmd
 * file that drives scale@cam / rotate@cam / crop@cam per frame (single-pixel steps: any scale size, exact crop offsets, never a
 * black edge: rolls are covered by extra zoom, the window is clamped inside the frame). Fast passages
 * get real motion blur: a 3-frame temporal blend (tmix) where the camera moves faster than a few pixels
 * a frame (it streaks along the true path, radially on a zoom), plus a gaussian for the fastest frames.
 *
 * Sync: `hits` are the shot-local seconds a move reacts to (kicks / beats / bars, filled from the song
 * when the move is saved, see musicvideo/cameraPlan.ts); a move landing ON a beat ends there (rush-in,
 * wind-up) or starts there (rush-out, close, crash-zoom).
 */
import { z } from 'zod';

export const CAMERA_MOVES = ['push-in', 'pull-out', 'rush-in', 'rush-out', 'wind-up', 'close', 'crash-zoom', 'snap-zoom', 'shake-hit', 'drift', 'dutch-roll', 'pan', 'orbit', 'breathe', 'rack-focus'] as const;
export type CameraMoveId = (typeof CAMERA_MOVES)[number];

/** Moves that react to hits (each kick / beat). */
export const HIT_MOVES: readonly CameraMoveId[] = ['snap-zoom', 'shake-hit'];

export const cameraMoveSchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  move: z.enum(CAMERA_MOVES),
  /** Seconds into the shot as seen. */
  start: z.number().min(0).max(60),
  end: z.number().min(0).max(60),
  /** 0.1 (a hint) … 1 (all the way). */
  amount: z.number().min(0.1).max(1).default(0.6),
  /** What the camera closes in on / turns around: the main character's face by default (fractions of the frame). */
  focus: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).default({ x: 0.5, y: 0.4 }),
  /** Pans, orbits and rolls: which way. */
  direction: z.enum(['left', 'right', 'up', 'down']).default('right'),
  /** What it follows in the song: free, every beat, every bar, every kick drum. */
  sync: z.enum(['free', 'beat', 'bar', 'kick']).default('free'),
  /** Shot-local seconds of the hits it reacts to (from the song; snap-zoom, shake-hit). */
  hits: z.array(z.number().min(0).max(60)).max(96).optional(),
  /** Cycles a second for breathe / hit-rate fallback when there are no hits. */
  rate: z.number().min(0.1).max(8).default(0.5),
  /** Placed by the director from the music; editing it makes it the artist's. */
  auto: z.boolean().optional(),
  /** Why it is there ("rushes into the drop at 32.1 s"), shown with it. */
  why: z.string().max(140).optional(),
});
export type CameraMove = z.infer<typeof cameraMoveSchema>;

/** One frame of the camera: the crop window (centre + zoom), roll, and how fast it is moving. */
export interface CameraState {
  /** ≥ 1: the window is 1/zoom of the frame. */
  zoom: number;
  /** Window centre, fractions of the frame. */
  x: number;
  y: number;
  /** Roll, degrees (clockwise positive). */
  angle: number;
  /** Lens softness, pixels at 1080p (rack focus). */
  soften: number;
}

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const smoother = (u: number): number => u * u * u * (u * (u * 6 - 15) + 10);
const easeOutCubic = (u: number): number => 1 - Math.pow(1 - u, 3);
const easeInOutCubic = (u: number): number => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const expoOut = (u: number): number => (u >= 1 ? 1 : 1 - Math.pow(2, -10 * u));
/** A damped overshoot after a landing (0 at the landing, rings out in ~0.4 s). */
const settle = (since: number): number => (since <= 0 ? 0 : Math.exp(-since * 9) * Math.sin(since * Math.PI * 2 * 2.6));
const sign = (direction: CameraMove['direction']): number => (direction === 'left' || direction === 'up' ? -1 : 1);

/** A move's own contribution at shot time t: zoom about its focus, pan (fractions of its view), roll, softness. */
interface Part {
  z: number;
  dx: number;
  dy: number;
  angle: number;
  soften: number;
}

function part(move: CameraMove, t: number): Part {
  const a = move.amount;
  const length = Math.max(0.05, move.end - move.start);
  const u = clamp((t - move.start) / length, 0, 1);
  const inside = t >= move.start && t <= move.end;
  const none: Part = { z: 1, dx: 0, dy: 0, angle: 0, soften: 0 };
  const hits = move.hits?.length ? move.hits : Array.from({ length: Math.max(1, Math.floor(length * move.rate) + 1) }, (_, index) => move.start + index / move.rate);
  /** The most recent hit at or before t inside the move, and the seconds since it. */
  const lastHit = (): number | null => {
    if (!inside) return null;
    let best: number | null = null;
    for (const hit of hits) if (hit <= t + 1e-6 && hit >= move.start - 1e-6) best = hit;
    return best === null ? null : t - best;
  };
  switch (move.move) {
    case 'push-in':
      return { ...none, z: 1 + (0.03 + 0.12 * a) * smoother(u) };
    case 'pull-out':
      return { ...none, z: 1 + (0.03 + 0.12 * a) * (1 - smoother(u)) };
    case 'rush-in': {
      // Accelerating all the way into the landing (the beat at `end`), then a short settle.
      const reach = 0.12 + 0.38 * a;
      const travel = Math.pow(u, 2.6);
      return { ...none, z: 1 + reach * travel + (t > move.end ? reach * 0.05 * settle(t - move.end) : 0) };
    }
    case 'rush-out': {
      const reach = 0.12 + 0.38 * a;
      return { ...none, z: 1 + reach * (1 - expoOut(u)) };
    }
    case 'wind-up': {
      // Close → eases back farther (the first 40 %), a breath, then charges in past the start, landing on the beat.
      const close = 0.1 + 0.15 * a;
      const back = 0.0;
      const reach = 0.25 + 0.4 * a;
      let z: number;
      if (u < 0.4) z = 1 + close + (back - close) * easeInOutCubic(u / 0.4);
      else if (u < 0.5) z = 1 + back;
      else z = 1 + back + (reach - back) * Math.pow((u - 0.5) / 0.5, 2.8);
      if (t > move.end) z += reach * 0.05 * settle(t - move.end);
      return { ...none, z };
    }
    case 'close': {
      if (!inside) return none;
      const tight = 0.15 + 0.35 * a;
      return { ...none, z: 1 + tight + 0.025 * u };
    }
    case 'crash-zoom': {
      const reach = 0.2 + 0.4 * a;
      const attack = 0.16;
      const release = 0.22;
      if (t < move.start) return none;
      if (t <= move.end) return { ...none, z: 1 + reach * easeOutCubic(clamp((t - move.start) / attack, 0, 1)) };
      const out = clamp((t - move.end) / release, 0, 1);
      return out >= 1 ? none : { ...none, z: 1 + reach * (1 - easeInOutCubic(out)) };
    }
    case 'snap-zoom': {
      const since = lastHit();
      if (since === null) return none;
      const depth = 0.025 + 0.075 * a;
      // One-frame attack, then an exponential release: the camera is hit, then recovers.
      const attack = Math.min(1, since / (1 / 48));
      return { ...none, z: 1 + depth * attack * Math.exp(-Math.max(0, since - 1 / 48) / 0.11) };
    }
    case 'shake-hit': {
      if (!inside) return none;
      const amplitude = 0.006 + 0.02 * a;
      // Always zoomed enough to hide the edges, eased in and out over 0.2 s so the cover never jumps.
      const edge = Math.min(1, (t - move.start) / 0.2, (move.end - t) / 0.2);
      const cover = 1 + 2.4 * amplitude * smoother(clamp(edge, 0, 1));
      const since = lastHit();
      if (since === null) return { ...none, z: cover };
      const decay = amplitude * Math.exp(-since / 0.16);
      const seed = (move.hits?.length ? hits.findIndex((hit) => Math.abs(t - since - hit) < 1e-6) : 0) + 1;
      return {
        z: cover,
        dx: decay * Math.sin(since * Math.PI * 2 * 11 + seed * 7.1),
        dy: decay * 0.7 * Math.cos(since * Math.PI * 2 * 13 + seed * 3.3),
        angle: decay * 35 * Math.sin(since * Math.PI * 2 * 9 + seed),
        soften: 0,
      };
    }
    case 'drift': {
      if (!inside && t < move.start) return none;
      const amplitude = 0.004 + 0.014 * a;
      // Fades in and out over 0.5 s at its edges so it never starts or stops with a jolt.
      const envelope = smoother(clamp(Math.min((t - move.start) / 0.5, (move.end - t) / 0.5), 0, 1));
      const e = envelope * amplitude;
      return {
        z: 1 + 2.4 * amplitude * smoother(clamp(Math.min((t - move.start) / 0.5, (move.end - t) / 0.5), 0, 1)),
        dx: e * (0.6 * Math.sin(Math.PI * 2 * 0.31 * t) + 0.4 * Math.sin(Math.PI * 2 * 0.73 * t + 1.3)),
        dy: e * (0.6 * Math.sin(Math.PI * 2 * 0.27 * t + 0.7) + 0.4 * Math.sin(Math.PI * 2 * 0.61 * t + 2.1)),
        angle: envelope * (0.15 + 0.5 * a) * Math.sin(Math.PI * 2 * 0.19 * t + 0.4),
        soften: 0,
      };
    }
    case 'dutch-roll':
      return { ...none, angle: sign(move.direction) * (3 + 9 * a) * smoother(u) };
    case 'pan': {
      const travel = 0.05 + 0.15 * a;
      const along = (smoother(u) - 0.5) * travel;
      const horizontal = move.direction === 'left' || move.direction === 'right';
      const s = sign(move.direction);
      return { ...none, z: 1 + travel * 1.05, dx: horizontal ? s * along : 0, dy: horizontal ? 0 : s * along };
    }
    case 'orbit': {
      const s = sign(move.direction);
      const travel = 0.04 + 0.06 * a;
      const e = smoother(u);
      return { z: 1.1 + 0.1 * a + 0.02 * Math.sin(Math.PI * u), dx: s * (e - 0.5) * travel, dy: 0, angle: s * (e - 0.5) * 2 * (1 + 2 * a), soften: 0 };
    }
    case 'breathe': {
      if (!inside) return none;
      const depth = 0.012 + 0.03 * a;
      const edge = smoother(clamp(Math.min((t - move.start) / 0.4, (move.end - t) / 0.4), 0, 1));
      return { ...none, z: 1 + depth * edge * (0.5 - 0.5 * Math.cos(Math.PI * 2 * (t - move.start) * move.rate)) };
    }
    case 'rack-focus':
      return t > move.end ? none : { ...none, soften: (2 + 8 * a) * (1 - smoother(u)) };
  }
}

/** Where the camera is at shot time t (all moves composed, the window kept inside the frame). */
export function cameraAt(moves: readonly CameraMove[], t: number): CameraState {
  let size = 1;
  let x = 0.5;
  let y = 0.5;
  let angle = 0;
  let soften = 0;
  for (const move of moves) {
    if (move.end <= move.start) continue;
    const p = part(move, t);
    if (p.z !== 1) {
      // Zoom about the focus point: it stays where it is on screen while everything else closes in.
      const fx = clamp(move.focus.x, 0, 1);
      const fy = clamp(move.focus.y, 0, 1);
      x = fx + (x - fx) / p.z;
      y = fy + (y - fy) / p.z;
      size /= p.z;
    }
    x += p.dx * size;
    y += p.dy * size;
    angle += p.angle;
    soften = Math.max(soften, p.soften);
  }
  size = clamp(size, 1 / 3, 1);
  const half = size / 2;
  return { zoom: 1 / size, x: clamp(x, half, 1 - half), y: clamp(y, half, 1 - half), angle, soften };
}

/** Extra zoom so a frame rolled by `degrees` never shows a corner. */
export function rollCover(degrees: number, frame: { width: number; height: number }): number {
  const theta = Math.abs((degrees * Math.PI) / 180);
  if (theta < 1e-4) return 1;
  return Math.cos(theta) + (Math.max(frame.width, frame.height) / Math.min(frame.width, frame.height)) * Math.sin(theta);
}

/** Pixels a frame corner travels between two camera states (output pixels): drives motion blur. */
export function cameraSpeed(a: CameraState, b: CameraState, frame: { width: number; height: number }): number {
  let most = 0;
  for (const [cx, cy] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ] as const) {
    // Where the output corner looks in the source frame, for each state.
    const at = (state: CameraState): [number, number] => [(state.x + (cx - 0.5) / state.zoom) * frame.width, (state.y + (cy - 0.5) / state.zoom) * frame.height];
    const [ax, ay] = at(a);
    const [bx, by] = at(b);
    // In output pixels (the source distance seen through the zoom), plus what the roll sweeps at the corner.
    const roll = (Math.abs(a.angle - b.angle) * Math.PI) / 180 * Math.hypot(frame.width, frame.height) / 2;
    most = Math.max(most, Math.hypot(ax - bx, ay - by) * Math.max(a.zoom, b.zoom) + roll);
  }
  return most;
}

/** Corner speed (px a frame at 1080p) above which the 3-frame motion-blur blend switches on. */
export const BLUR_FROM = 3.2;

export interface CameraRender {
  /** Filters for the shot's -vf / filter chain (the sendcmd file must exist when ffmpeg runs). */
  filters: string[];
  /** The sendcmd file's contents. */
  commands: string;
  /** Seconds of the shot with motion blur, for the report. */
  blurred: number;
}

const r = (value: number, digits = 3): string => value.toFixed(digits);

/**
 * The camera moves of one shot as ffmpeg filters on the conformed frame (`frames` frames at `fps`,
 * W×H): the per-frame path written to a sendcmd file (`commandsPath`, already escaped for a filter
 * argument by the caller), scale@ / rotate@ / crop@ instances it drives, then motion blur where the
 * camera moves fast and the rack focus. Returns null when the shot has no moves.
 */
export function cameraRender(moves: readonly CameraMove[], frame: { width: number; height: number; fps: number; frames: number; offset?: number }, commandsPath: string, tag: string): CameraRender | null {
  const live = moves.filter((move) => move.end > move.start);
  if (!live.length) return null;
  const { width: W, height: H, fps } = frame;
  const rolls = live.some((move) => ['shake-hit', 'drift', 'dutch-roll', 'orbit'].includes(move.move));
  const scale1080 = Math.min(W, H) / 1080;
  const lines: string[] = [];
  const fast: [number, number][] = [];
  const soft: [number, number, number][] = [];
  // Frames the picture is actually rolled (rotate is a full per-pixel pass: never run it level).
  const rolled: [number, number][] = [];
  let previous: CameraState | null = null;
  let last = '';
  for (let n = 0; n < frame.frames; n += 1) {
    // The command fires at the frame's own time; the moves run on the shot clock (minus any lead-in handle).
    const at = n / fps;
    const t = at - (frame.offset ?? 0);
    const state = cameraAt(live, t);
    const cover = rollCover(state.angle, frame);
    const k = state.zoom * cover;
    // Any integer size and an exact (odd too) crop offset, so a slow push never steps by two pixels.
    // (Scale, then crop at the frame's size: ffmpeg 6.1 stalls when a crop's own size changes by command.)
    const sw = Math.max(W, Math.round(W * k));
    const sh = Math.max(H, Math.round(H * k));
    // The window centre after the roll (the roll turns the scaled picture about its own middle).
    const theta = (state.angle * Math.PI) / 180;
    const ox = (state.x - 0.5) * sw;
    const oy = (state.y - 0.5) * sh;
    const rx = ox * Math.cos(theta) - oy * Math.sin(theta);
    const ry = ox * Math.sin(theta) + oy * Math.cos(theta);
    const cx = clamp(Math.round(sw / 2 + rx - W / 2), 0, sw - W);
    const cy = clamp(Math.round(sh / 2 + ry - H / 2), 0, sh - H);
    const parts = [`scale@${tag} w ${sw}`, `scale@${tag} h ${sh}`, ...(rolls ? [`rotate@${tag} a ${r(theta, 5)}`] : []), `crop@${tag} x ${cx}`, `crop@${tag} y ${cy}`];
    // (A roll that never leaves level drops its rotate filter; its commands are stripped below.)
    const line = parts.join(', ');
    // Only frames where something changes (a held framing costs nothing).
    if (line !== last) lines.push(`${r(at, 4)} ${line};`);
    last = line;
    if (previous && cameraSpeed(previous, state, frame) / scale1080 > BLUR_FROM) {
      const open = fast.at(-1);
      if (open && Math.abs(open[1] - at) < 1.5 / fps) open[1] = at + 1 / fps;
      else fast.push([at - 1 / fps, at + 1 / fps]);
    }
    if (rolls && Math.abs(state.angle) > 0.002) {
      const open = rolled.at(-1);
      if (open && Math.abs(open[1] - at) < 1.5 / fps) open[1] = at + 1 / fps;
      else rolled.push([at - 0.5 / fps, at + 1 / fps]);
    }
    if (state.soften > 0.05) {
      const sigma = +(state.soften * scale1080 * 0.6).toFixed(1);
      const open = soft.at(-1);
      if (open && open[2] === sigma && Math.abs(open[1] - at) < 1.5 / fps) open[1] = at + 1 / fps;
      else soft.push([at, at + 1 / fps, sigma]);
    }
    previous = state;
  }
  const windows = (list: readonly (readonly [number, number, ...number[]])[]): string => list.map(([from, to]) => `between(t,${r(Math.max(0, from))},${r(to)})`).join('+');
  // Steps of the rack focus: a few blur levels (each its own enable window), fading to sharp.
  const softLevels = new Map<number, [number, number][]>();
  for (const [from, to, sigma] of soft) {
    const level = Math.max(0.5, Math.round(sigma * 2) / 2);
    softLevels.set(level, [...(softLevels.get(level) ?? []), [from, to]]);
  }
  const filters = [
    `sendcmd=f=${commandsPath}`,
    `scale@${tag}=w=${W}:h=${H}:flags=bicubic`,
    ...(rolled.length ? [`rotate@${tag}=a=0:ow=iw:oh=ih:c=black:bilinear=1:enable='${windows(rolled)}'`] : []),
    // exact=1: odd offsets too (chroma lands half a pixel off, invisible) without a 4:4:4 round trip,
    // which cost about a third of the render time.
    `crop@${tag}=w=${W}:h=${H}:x=0:y=0:exact=1`,
    // Motion blur where the camera moves fast: a 3-frame blend along its real path.
    ...(fast.length ? [`tmix=frames=3:weights='1 2 1':enable='${windows(fast)}'`] : []),
    ...[...softLevels.entries()].map(([sigma, list]) => `gblur=sigma=${sigma}:enable='${windows(list)}'`),
  ];
  const commands = rolled.length ? lines : lines.map((line) => line.replace(new RegExp(`, rotate@${tag} a [^,;]+`, 'g'), ''));
  return { filters, commands: `${commands.join('\n')}\n`, blurred: +fast.reduce((sum, [from, to]) => sum + (to - from), 0).toFixed(2) };
}

/** Readable name per move (reports, the director's notes). */
export const CAMERA_LABELS: Record<CameraMoveId, string> = {
  'push-in': 'Push in',
  'pull-out': 'Pull out',
  'rush-in': 'Rush in',
  'rush-out': 'Rush out',
  'wind-up': 'Wind-up rush',
  close: 'Close (punch-in)',
  'crash-zoom': 'Crash zoom',
  'snap-zoom': 'Kick snap',
  'shake-hit': 'Camera hit',
  drift: 'Hand-held drift',
  'dutch-roll': 'Dutch roll',
  pan: 'Pan / tilt',
  orbit: 'Orbit',
  breathe: 'Breathe',
  'rack-focus': 'Rack focus',
};
