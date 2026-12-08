/**
 * The platform's shared transitions + effects library. Every video product renders through it:
 * reels, commercials, music videos (studio/assemble.ts via studio/cinema.ts + studio/clipEdits.ts),
 * and the photo tools take the still-picture effects (grain, vignette, RGB split, bars, glow, mono).
 * The browser mirror is fe/src/utils/fxLibrary.ts (same ids, CSS previews): keep the two in step.
 *
 * TRANSITIONS  between two shots (ffmpeg xfade; length in beats of the song, `seconds` without one)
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
  squeeze: { xfade: 'squeezeh', seconds: 0.4, beats: 0.75 },
  'fade-mono': { xfade: 'fadegrays', seconds: 0.7, beats: 1.5 },
} as const;

export const FX_EFFECTS = [
  'shake',
  'glitch',
  'rgb-split',
  'strobe',
  'beat-pulse',
  'vhs',
  'grain',
  'vignette',
  'bars',
  'glow',
  'mono-flash',
  'blur-in',
] as const;
export type FxEffect = (typeof FX_EFFECTS)[number];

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
export function effectFilters(effects: readonly ShotEffect[], frame: { width: number; height: number; fps: number; length: number }): string[] {
  const out: string[] = [];
  effects.forEach((fx, index) => {
    const start = Math.max(0, fx.start);
    const end = Math.min(frame.length, Math.max(start + 0.05, fx.end));
    if (end <= start) return;
    const on = `between(t,${n(start)},${n(end)})`;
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
        const burst = `${on}*lt(mod(t-${n(start)},${n(period)}),${n(Math.min(period * 0.5, 0.14))})`;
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
        const hit = `${on}*lt(mod(t-${n(start)},${n(period)}),0.06)`;
        out.push(`eq=brightness=${n(0.15 + 0.35 * a)}:enable='${hit}'`);
        break;
      }
      case 'beat-pulse': {
        // The picture punches in on every beat and settles (a few % at most: still real footage).
        const depth = 0.02 + 0.05 * a;
        const z = `if(between(on/${frame.fps},${n(start)},${n(end)}),1+${n(depth)}*exp(-mod(on/${frame.fps}-${n(start)},${n(period)})*9),1)`;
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
        const label = `fxg${index}`;
        out.push(`split[${label}a][${label}b];[${label}b]gblur=sigma=${n(8 + 10 * a)}[${label}c];[${label}a][${label}c]blend=all_mode=screen:all_opacity=${n(0.12 + 0.25 * a)}:enable='${on}'`);
        break;
      }
      case 'mono-flash': {
        const hit = `${on}*lt(mod(t-${n(start)},${n(period)}),${n(Math.min(period * 0.5, 0.2))})`;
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
