/**
 * The platform's shared transitions + effects library. Every video product renders through it:
 * reels, commercials, music videos (studio/assemble.ts via studio/cinema.ts + studio/clipEdits.ts),
 * and the photo tools take the still-picture effects (grain, vignette, RGB split, bars, glow, mono).
 * The browser mirror is fe/src/utils/fxLibrary.ts (same ids, CSS previews): keep the two in step.
 *
 * TRANSITIONS  between two shots (ffmpeg xfade; length in beats of the song, `seconds` without one)
 * CINEMATIC    the native cinematic library: camera moves and light across the cut (zoom punch,
 *              spin, whip pan with motion blur, light leak, film burn, luma fade, exposure punch, film
 *              shutter, chroma tear, lens dip, bounce, dolly push). Each is the outgoing shot's tail
 *              and the incoming shot's head moved / blurred / exposed with fast native filters
 *              (cinematicFilters), an xfade between them, and for the light ones a soft light plate
 *              drawn small and scaled up (cinematicPlate). Per-pixel custom xfade expressions were
 *              measured at 0.3-2 s a 1080p frame: too slow for a film, so none are used.
 * EFFECTS      on a shot, for a window of it (ffmpeg filters on the conformed frame, timed with `t`)
 *
 * Ids are at most 16 characters (studio_scenes.transition is varchar(16)).
 */
import { z } from 'zod';

export const FX_TRANSITIONS = {
  cut: { xfade: 'fade', seconds: 0, beats: 0 },
  crossfade: { xfade: 'fade', seconds: 0.6, beats: 1 },
  'dip-black': { xfade: 'fadeblack', seconds: 0.8, beats: 1.5 },
  'flash-white': { xfade: 'fadewhite', seconds: 0.3, beats: 0.5 },
  'whip-left': { xfade: 'smoothleft', seconds: 0.35, beats: 0.75 },
  'whip-right': { xfade: 'smoothright', seconds: 0.35, beats: 0.75 },
  'zoom-in': { xfade: 'zoomin', seconds: 0.5, beats: 1 },
  'wipe-up': { xfade: 'wipeup', seconds: 0.5, beats: 1 },
  dissolve: { xfade: 'dissolve', seconds: 0.6, beats: 1 },
  'circle-open': { xfade: 'circleopen', seconds: 0.6, beats: 1 },
  // The library additions (ffmpeg 4.3+ xfade names only).
  glitch: { xfade: 'pixelize', seconds: 0.3, beats: 0.5 },
  'slide-left': { xfade: 'slideleft', seconds: 0.4, beats: 0.75 },
  'slide-right': { xfade: 'slideright', seconds: 0.4, beats: 0.75 },
  'slide-up': { xfade: 'slideup', seconds: 0.4, beats: 0.75 },
  'blur-through': { xfade: 'hblur', seconds: 0.45, beats: 1 },
  'clock-wipe': { xfade: 'radial', seconds: 0.6, beats: 1 },
  'iris-close': { xfade: 'circleclose', seconds: 0.6, beats: 1 },
  'doors-open': { xfade: 'vertopen', seconds: 0.5, beats: 1 },
  'blinds': { xfade: 'hlslice', seconds: 0.5, beats: 1 },
  diagonal: { xfade: 'diagtl', seconds: 0.5, beats: 1 },
  // Was squeezeh (the shot shrank to a line): now a zoom-through, the frame stays full.
  squeeze: { xfade: 'zoomin', seconds: 0.4, beats: 0.75 },
  'fade-mono': { xfade: 'fadegrays', seconds: 0.7, beats: 1.5 },
  // The cinematic library (see CINEMATIC below): the xfade is the blend under the moves.
  'zoom-punch': { xfade: 'fade', seconds: 0.5, beats: 1 },
  'spin-blur': { xfade: 'fade', seconds: 0.5, beats: 1 },
  'whip-pan': { xfade: 'slideleft', seconds: 0.35, beats: 0.75 },
  'light-leak': { xfade: 'fade', seconds: 1, beats: 2 },
  'film-burn': { xfade: 'fade', seconds: 0.8, beats: 1.5 },
  'luma-fade': { xfade: 'fadefast', seconds: 1, beats: 2 },
  'exposure-punch': { xfade: 'fade', seconds: 0.4, beats: 0.75 },
  shutter: { xfade: 'fade', seconds: 0.5, beats: 1 },
  'chroma-tear': { xfade: 'fade', seconds: 0.3, beats: 0.5 },
  'lens-dip': { xfade: 'fade', seconds: 0.8, beats: 1.5 },
  'bounce-in': { xfade: 'fade', seconds: 0.5, beats: 1 },
  'dolly-push': { xfade: 'fade', seconds: 1, beats: 2 },
} as const;
export type FxTransition = keyof typeof FX_TRANSITIONS;

/** The cinematic library's ids (their moves + light come from cinematicFilters / cinematicPlate). */
export const CINEMATIC_TRANSITIONS = ['zoom-punch', 'spin-blur', 'whip-pan', 'light-leak', 'film-burn', 'luma-fade', 'exposure-punch', 'shutter', 'chroma-tear', 'lens-dip', 'bounce-in', 'dolly-push'] as const satisfies readonly FxTransition[];
export type CinematicTransition = (typeof CINEMATIC_TRANSITIONS)[number];
export const isCinematic = (id: string): id is CinematicTransition => (CINEMATIC_TRANSITIONS as readonly string[]).includes(id);
/** Longest a cinematic transition runs (seconds): the slow, filmic ones may take two beats of a slow song. */
export const CINEMATIC_MAX_SECONDS = 1.6;

export const FX_EFFECTS = [
  'shake',
  'glitch',
  'rgb-split',
  'strobe',
  'beat-pulse',
  'bounce',
  'vhs',
  'grain',
  'vignette',
  'bars',
  'glow',
  'mono-flash',
  'blur-in',
] as const;
export type FxEffect = (typeof FX_EFFECTS)[number];

/* ------------------------------------------------------------------ cinematic transitions */

const f = (value: number): string => value.toFixed(4);

/**
 * Filters for one side of a cinematic transition, on that shot's own clock (`t` from its first frame).
 * `side` 'out' = the outgoing shot over its last `seconds` (window from `from`); 'in' = the incoming
 * shot over its first `seconds` (from = 0). Every move keeps the frame full (zoom ≥ 1, crops inside),
 * so no black edges; outside the window each filter is a no-op (zoom 1, enable windows).
 */
export function cinematicFilters(id: CinematicTransition, side: 'out' | 'in', window: { from: number; seconds: number }, frame: { width: number; height: number }): string[] {
  const { from, seconds: d } = window;
  const to = from + d;
  // Progress through the window, 0 → 1 (u), and toward the cut (k: 0 far from it → 1 at the cut).
  const u = `clip((t-${f(from)})/${f(d)},0,1)`;
  const k = side === 'out' ? u : `(1-${u})`;
  const inside = `between(t,${f(from)},${f(to)})`;
  const W = frame.width;
  const H = frame.height;
  const zoom = (z: string, x?: string, y?: string): string[] => [
    `scale=w='trunc(iw*(${z})/2)*2':h='trunc(ih*(${z})/2)*2':eval=frame:flags=bicubic`,
    `crop=w=${W}:h=${H}:x='${x ?? '(iw-ow)/2'}':y='${y ?? '(ih-oh)/2'}'`,
  ];
  // Motion blur that builds toward the cut (stepped: blur strength can't follow an expression).
  const blur = (sigma: number, vertical = true, steps: readonly number[] = [0.35, 0.65, 0.85]): string[] =>
    steps.map((at, step) => {
      const window = side === 'out' ? `between(t,${f(from + d * at)},${f(to)})` : `between(t,0,${f(d * (1 - at))})`;
      return `gblur=sigma=${f((sigma * (step + 1)) / 3)}${vertical ? '' : ':sigmaV=0.01'}:enable='${window}'`;
    });
  const flash = (amount: number): string => `eq=brightness='${f(amount)}*pow(${k},2)*${inside}':eval=frame`;
  switch (id) {
    case 'zoom-punch':
      // Out: the camera punches in toward the cut; in: arrives already pushed in and settles.
      return side === 'out' ? [...zoom(`1+0.38*pow(${k},2)*${inside}`), ...blur(9), flash(0.12)] : [...zoom(`1+0.28*pow(${k},2)*${inside}`), ...blur(9), flash(0.12)];
    case 'spin-blur': {
      // A roll of the camera into the cut and out of it the other way; zoomed so no corner shows.
      const angle = `${side === 'out' ? '' : '-'}0.38*pow(${k},1.6)*${inside}`;
      const cover = `(cos(${angle.replace(/^-/, '')})+${f(Math.max(W, H) / Math.min(W, H))}*sin(abs(${angle})))`;
      // Scaled up to cover, rotated at that size, then cropped back: the corners never show.
      return [`scale=w='trunc(iw*(${cover})/2)*2':h='trunc(ih*(${cover})/2)*2':eval=frame:flags=bicubic`, `rotate=a='${angle}':c=black`, `crop=w=${W}:h=${H}`, ...blur(8)];
    }
    case 'whip-pan': {
      // A fast pan: the shots slide across (the xfade) under heavy horizontal motion blur, the camera
      // already moving before the cut and still settling after it.
      const travel = side === 'out' ? `(iw-ow)/2*(1+pow(${k},2)*${inside})` : `(iw-ow)/2*(1-pow(${k},2)*${inside})`;
      return [...zoom('1.12', travel), ...blur(40, false, [0.05, 0.25, 0.5])];
    }
    case 'light-leak':
      return [`eq=brightness='0.07*sin(PI*${u})*${inside}':saturation='1+0.15*sin(PI*${u})*${inside}':eval=frame`];
    case 'film-burn':
      return [`eq=brightness='0.18*pow(${k},3)*${inside}':contrast='1+0.15*pow(${k},2)*${inside}':eval=frame`];
    case 'luma-fade':
      return [];
    case 'exposure-punch':
      // Blown out right at the cut (the peak is a frame or two), the next shot comes down from bright.
      return [`eq=brightness='0.5*pow(${k},3)*${inside}':contrast='1-0.25*pow(${k},3)*${inside}':eval=frame`, ...blur(6)];
    case 'shutter': {
      // A film gate: the frame flickers and slips a few lines on each gate pulse.
      const pulse = `abs(sin(t*PI*${side === 'out' ? 18 : 18}))`;
      return [...zoom(`1+0.06*${inside}`, undefined, `(ih-oh)/2+(ih-oh)/2*${k}*${inside}*sin(t*PI*18)`), `eq=brightness='-0.2*${k}*${pulse}*${inside}':eval=frame`];
    }
    case 'chroma-tear': {
      const shift = Math.round(8 + W / 120);
      return [
        `rgbashift=rh=-${shift}:bh=${shift}:gv=${Math.round(shift / 4)}:enable='${side === 'out' ? `between(t,${f(from + d * 0.3)},${f(to)})` : `between(t,0,${f(d * 0.7)})`}'`,
        `noise=alls=28:allf=t:enable='${inside}'`,
        ...zoom(`1+0.05*${inside}`, `(iw-ow)/2+(iw-ow)/2*sin(t*91)*${k}*${inside}`),
      ];
    }
    case 'lens-dip':
      // The lens closes down: vignette in, defocus and a dip toward dark at the cut (never full black).
      return [`vignette=angle='0.2+0.9*${k}*${inside}':eval=frame`, `eq=brightness='-0.3*pow(${k},2)*${inside}':eval=frame`, ...blur(7)];
    case 'bounce-in':
      // In: the shot lands with a damped bounce; out: a small push into the cut.
      return side === 'out'
        ? zoom(`1+0.06*pow(${k},2)*${inside}`)
        : zoom(`1+0.16*abs(exp(-4.5*${u})*cos(3.2*PI*${u}))*${inside}`);
    case 'dolly-push':
      // A slow push that carries across the dissolve: one continuous camera move over the cut.
      return zoom(side === 'out' ? `1+0.07*${u}*${inside}` : `1+0.07*(1-${u})*${inside}`);
  }
}

/**
 * The light over the cut for light leaks and film burns: a soft, warm, moving light drawn at 256 px
 * and scaled up (light has no detail; drawing it small keeps it fast), with an alpha to lay over the
 * picture. Returns the source chain for the plate (null = no plate), already at the frame's size.
 */
export function cinematicPlate(id: CinematicTransition, seconds: number, frame: { width: number; height: number; fps: number }): string | null {
  const w = 256;
  const h = Math.max(16, Math.round((256 * frame.height) / frame.width / 2) * 2);
  const P = `(T/${f(seconds)})`;
  const source = `color=c=black:s=${w}x${h}:r=${frame.fps}:d=${f(seconds)},format=rgba`;
  const scale = `scale=${frame.width}:${frame.height}:flags=bicubic`;
  if (id === 'light-leak') {
    // A warm amber-to-rose light sweeping across, brightest mid-cut.
    const glow = `exp(-pow((X/W-(${P}*1.5-0.25))*2.6,2)-pow((Y/H-0.35)*1.4,2))*sin(PI*${P})`;
    // Hot (near white) at its core, amber to rose at its edge.
    return `${source},geq=r='255':g='150+100*${glow}':b='80+150*pow(${glow},2)':a='255*0.8*${glow}',${scale}`;
  }
  if (id === 'film-burn') {
    // A hot burn blooming from the corner, peaking at the cut and pulling back off the next shot:
    // white at its core, orange at its ragged edge (low-frequency wobble: no blocks when scaled up).
    const reach = `(1.05*sin(PI*${P}))`;
    const d = `hypot(X/W-0.92,(Y/H-0.15)*0.8)+0.07*sin(X/W*9+T*3)*sin(Y/H*7-T*2)`;
    const heat = `clip((${reach}-(${d}))*2.5,0,1)`;
    return `${source},geq=r='255':g='110+145*${heat}':b='30+215*pow(${heat},3)':a='255*clip(${heat}*1.3,0,1)',gblur=sigma=3,${scale}`;
  }
  return null;
}

/** One effect on a shot: what, when (seconds into the shot as seen), how strong, and how often (beat effects). */
export const effectSchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  effect: z.enum(FX_EFFECTS),
  start: z.number().min(0).max(60),
  end: z.number().min(0).max(60),
  /** 0.2 (a hint) … 1 (full). */
  amount: z.number().min(0.1).max(1).default(0.6),
  /** Hits per second for beat effects (strobe, pulse, glitch bursts): the song's beat when known. */
  rate: z.number().min(0.25).max(8).default(2),
  /** Placed by the director from the music (polish.ts smart effects); editing it makes it the artist's. */
  auto: z.boolean().optional(),
  /** Why it is there ("drum roll 12.4-13.5 s"), shown with it. */
  why: z.string().max(120).optional(),
});
export type ShotEffect = z.infer<typeof effectSchema>;

/** The still-picture effects (the photo tools take these; time-based ones make no sense on a still). */
export const STILL_EFFECTS: readonly FxEffect[] = ['rgb-split', 'vhs', 'grain', 'vignette', 'bars', 'glow'];

const n = (value: number): string => value.toFixed(3);

/**
 * ffmpeg filters for a shot's effects on the conformed frame (width x height at fps). `t` is the
 * time into the shot as seen (the conform pass starts its clock at the trim-in). Every filter is
 * limited to its window. Labels are local to the per-shot -vf graph, so `;` segments are safe there.
 */
export function effectFilters(
  effects: readonly ShotEffect[],
  /** `offset` turns effect time into the chain's time (a transition's lead-in comes first; a marker cut the head off); `tag` keeps labels apart when one graph holds several clips. */
  frame: { width: number; height: number; fps: number; length: number; offset?: number; tag?: string },
): string[] {
  const offset = frame.offset ?? 0;
  const out: string[] = [];
  effects.forEach((fx, index) => {
    const begin = fx.start + offset;
    const start = Math.max(0, begin);
    const end = Math.min(frame.length, Math.max(begin + 0.05, fx.end + offset));
    if (end <= start) return;
    const on = `between(t,${n(start)},${n(end)})`;
    // Beats are counted from where the effect really begins, also when that is before this chain starts.
    const since = begin < 0 ? `+${n(-begin)}` : `-${n(begin)}`;
    const a = fx.amount;
    const period = 1 / fx.rate;
    switch (fx.effect) {
      case 'shake': {
        // A hand-held / bass-hit vibration: the frame jitters inside a 6 % safe crop, scaled back.
        const range = 0.03 * a;
        out.push(
          `crop=w=iw*${n(1 - range * 2)}:h=ih*${n(1 - range * 2)}:x='(iw-ow)/2+${on}*iw*${n(range)}*sin(t*73)*cos(t*29)':y='(ih-oh)/2+${on}*ih*${n(range)}*cos(t*67)*sin(t*31)'`,
          `scale=${frame.width}:${frame.height}:flags=bicubic`,
        );
        break;
      }
      case 'glitch': {
        // Digital glitch bursts on the beat: colour channels tear apart, the picture breaks up briefly.
        const burst = `${on}*lt(mod(t${since},${n(period)}),${n(Math.min(period * 0.5, 0.14))})`;
        const shift = Math.round(6 + 18 * a);
        out.push(`rgbashift=rh=-${shift}:bh=${shift}:gv=${Math.round(shift / 3)}:enable='${burst}'`, `noise=alls=${Math.round(20 + 40 * a)}:allf=t:enable='${burst}'`);
        break;
      }
      case 'rgb-split': {
        const shift = Math.max(1, Math.round(2 + 6 * a));
        out.push(`rgbashift=rh=-${shift}:bh=${shift}:enable='${on}'`);
        break;
      }
      case 'strobe': {
        const hit = `${on}*lt(mod(t${since},${n(period)}),0.06)`;
        out.push(`eq=brightness=${n(0.15 + 0.35 * a)}:enable='${hit}'`);
        break;
      }
      case 'beat-pulse': {
        // The picture punches in on every beat and settles (a few % at most: still real footage).
        const depth = 0.02 + 0.05 * a;
        const z = `if(between(on/${frame.fps},${n(start)},${n(end)}),1+${n(depth)}*exp(-mod(on/${frame.fps}${since},${n(period)})*9),1)`;
        out.push(`zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${frame.width}x${frame.height}:fps=${frame.fps}`);
        break;
      }
      case 'bounce': {
        // An elastic punch on each hit: the picture jumps in and settles with a damped bounce (a few %).
        const depth = 0.025 + 0.06 * a;
        const m = `mod(on/${frame.fps}${since},${n(period)})`;
        const z = `if(between(on/${frame.fps},${n(start)},${n(end)}),1+${n(depth)}*exp(-${m}*6)*abs(cos(${m}*PI*2.5/${n(period)})),1)`;
        out.push(`zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${frame.width}x${frame.height}:fps=${frame.fps}`);
        break;
      }
      case 'vhs':
        out.push(`rgbashift=rh=3:bh=-3:enable='${on}'`, `noise=alls=${Math.round(8 + 14 * a)}:allf=t+u:enable='${on}'`, `eq=saturation=${n(1 + 0.25 * a)}:contrast=1.05:enable='${on}'`);
        break;
      case 'grain':
        out.push(`noise=alls=${Math.round(4 + 12 * a)}:allf=t+u:enable='${on}'`);
        break;
      case 'vignette':
        out.push(`vignette=angle=${n(0.35 + 0.45 * a)}:enable='${on}'`);
        break;
      case 'bars': {
        // Cinema letterbox bars (2.39:1 feel on a wide frame; proportionate on vertical).
        const bar = Math.round(frame.height * (0.06 + 0.06 * a));
        out.push(`drawbox=x=0:y=0:w=iw:h=${bar}:color=black:t=fill:enable='${on}'`, `drawbox=x=0:y=ih-${bar}:w=iw:h=${bar}:color=black:t=fill:enable='${on}'`);
        break;
      }
      case 'glow': {
        // Soft bloom: a blurred copy screened over the picture (glamour, not haze).
        const label = `fxg${frame.tag ?? ''}${index}`;
        out.push(`split[${label}a][${label}b];[${label}b]gblur=sigma=${n(8 + 10 * a)}[${label}c];[${label}a][${label}c]blend=all_mode=screen:all_opacity=${n(0.12 + 0.25 * a)}:enable='${on}'`);
        break;
      }
      case 'mono-flash': {
        const hit = `${on}*lt(mod(t${since},${n(period)}),${n(Math.min(period * 0.5, 0.2))})`;
        out.push(`hue=s=0:enable='${hit}'`);
        break;
      }
      case 'blur-in': {
        // The shot comes into focus over its window.
        out.push(`boxblur=luma_radius=${Math.round(4 + 10 * a)}:luma_power=1:enable='between(t,${n(start)},${n(start + (end - start) * 0.5)})'`);
        break;
      }
    }
  });
  return out;
}
