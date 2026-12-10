/**
 * The cut plan shared by every renderer of a timeline (the master in assemble.ts, the range export in
 * musicvideo/rangeExport.ts): frame-exact cuts, transition handles from real footage, and the ffmpeg
 * join graph (hard cuts concatenated, blends as xfades with the cinematic library's moves and light).
 *
 * Frame-exact: every scene starts on the frame nearest its place in the song (round(Σ lengths × fps)),
 * so rounding never accumulates and the picture can't drift from the song over many scenes.
 *
 * Blends sit CENTRED on the cut: half of the blend before it, half after, so the middle of a dissolve,
 * the white of a flash, the peak of a zoom punch lands exactly on the beat the cut is on (the timeline
 * preview draws them the same way). That takes footage on both sides: the outgoing shot plays on past
 * its cut (its tail handle) and the incoming one starts a little early (its head handle). A lip-synced
 * shot never starts early (its words would move), so then the whole blend sits after the cut, on the
 * outgoing shot's spare footage; with no spare footage on one side the blend shortens to what exists,
 * or becomes a hard cut. Never a frozen frame dissolving.
 */
import { cinematicFilters, cinematicPlate, isCinematic } from '../media/fxLibrary.js';
import { TRANSITIONS, transitionSeconds, type Transition } from './cinema.js';

export interface CutPlan {
  /** Frame each scene starts on (length + 1: the last entry is the end). */
  startFrames: number[];
  /** Frames each scene is seen for. */
  sceneFrames: number[];
  /** Extra frames before / after each scene's own (transition handles). */
  head: number[];
  tail: number[];
  /** Blend frames between scene i-1 and i. */
  blend: number[];
  /** Where a blend came out shorter than asked (not enough footage). */
  notes: string[];
}

export interface PlanInput {
  /** Seconds each scene is seen for. */
  lengths: readonly number[];
  /** The transition out of each scene (into the next). */
  transitions: readonly Transition[];
  /** Seconds of usable footage each scene has from its trim-in (after speed). */
  available: readonly number[];
  /** Lip-synced scenes never start early. */
  lipSync: readonly boolean[];
  bpm: number | null;
  fps: number;
}

export function planCuts(input: PlanInput): CutPlan {
  const { fps } = input;
  const count = input.lengths.length;
  const startFrames: number[] = [];
  let at = 0;
  for (const length of input.lengths) {
    startFrames.push(Math.round(at * fps));
    at += length;
  }
  startFrames.push(Math.round(at * fps));
  const sceneFrames = input.lengths.map((_, index) => Math.max(1, startFrames[index + 1]! - startFrames[index]!));
  const head = new Array<number>(count).fill(0);
  const tail = new Array<number>(count).fill(0);
  const blend = new Array<number>(count).fill(0);
  const notes: string[] = [];
  for (let index = 1; index < count; index += 1) {
    const wanted = Math.round(transitionSeconds(input.transitions[index - 1]!, input.bpm) * fps);
    if (wanted < 2) continue;
    // Never longer than half of either shot.
    const cap = Math.min(wanted, Math.floor(sceneFrames[index - 1]! / 2), Math.floor(sceneFrames[index]! / 2));
    const spareOut = Math.floor(input.available[index - 1]! * fps - sceneFrames[index - 1]! - head[index - 1]! + 0.001);
    const spareIn = input.lipSync[index] ? 0 : Math.floor(input.available[index]! * fps - sceneFrames[index]! + 0.001);
    const before = Math.floor(cap / 2);
    const after = cap - before;
    if (spareIn >= before && spareOut >= after) {
      // Centred on the cut (the beat).
      head[index] = before;
      tail[index - 1] = after;
      blend[index] = cap;
    } else if (spareOut >= cap) {
      tail[index - 1] = blend[index] = cap;
    } else if (spareIn >= cap) {
      head[index] = blend[index] = cap;
    } else {
      // Whatever both sides can give, still as centred as the footage allows.
      const fromIn = Math.max(0, Math.min(spareIn, before));
      const fromOut = Math.max(0, Math.min(spareOut, cap - fromIn));
      const best = fromIn + fromOut;
      if (best < 3) {
        notes.push(`scene ${index} → ${index + 1}: hard cut (not enough footage for the blend)`);
        continue;
      }
      head[index] = fromIn;
      tail[index - 1] = fromOut;
      blend[index] = best;
    }
    if (blend[index]! < wanted) notes.push(`scene ${index} → ${index + 1}: ${blend[index]} of ${wanted} frames (not enough footage for the full blend)`);
  }
  return { startFrames, sceneFrames, head, tail, blend, notes };
}

/** Frames a scene's segment holds (its own + its handles). */
export const segmentFrames = (plan: CutPlan, index: number): number => plan.head[index]! + plan.sceneFrames[index]! + plan.tail[index]!;

/** A shot's side of the cinematic transitions either side of it (none for plain blends and cuts). */
export function cinematicSides(plan: CutPlan, transitions: readonly Transition[], index: number, frame: { width: number; height: number; fps: number }): string[] {
  const frames = segmentFrames(plan, index);
  const into = index > 0 ? transitions[index - 1]! : null;
  const outOf = index < transitions.length - 1 ? transitions[index]! : null;
  const inFrames = plan.blend[index] ?? 0;
  const outFrames = plan.blend[index + 1] ?? 0;
  return [
    ...(into && isCinematic(into) && inFrames >= 3 ? cinematicFilters(into, 'in', { from: 0, seconds: inFrames / frame.fps }, frame) : []),
    ...(outOf && isCinematic(outOf) && outFrames >= 3 ? cinematicFilters(outOf, 'out', { from: (frames - outFrames) / frame.fps, seconds: outFrames / frame.fps }, frame) : []),
  ];
}

/**
 * The join: segment labels in, one picture out. Hard cuts concatenate (no ghost frame); blends are
 * xfades from the blend's first frame, with a light plate laid over light leaks / film burns.
 */
export function joinGraph(plan: CutPlan, transitions: readonly Transition[], labels: readonly string[], frame: { width: number; height: number; fps: number }, prefix = 'x'): { graph: string[]; out: string } {
  const { fps } = frame;
  const graph: string[] = [];
  // Every link into a blend states its frame rate and clock again: ffmpeg 7 (the Linux build) leaves a
  // stream's rate unset after setpts / concat, and xfade refuses a link without a constant rate.
  const steady = `fps=${fps},settb=1/${fps}`;
  let last = labels[0]!;
  let chainEnd = segmentFrames(plan, 0);
  for (let index = 1; index < labels.length; index += 1) {
    const out = `[${prefix}${index}]`;
    const frames = plan.blend[index]!;
    const length = segmentFrames(plan, index);
    if (frames === 0) {
      // concat hands out a 1/1000000 timebase; back to the frame clock, or a blend after it refuses the link.
      graph.push(`${last}${labels[index]}concat=n=2:v=1:a=0,${steady}${out}`);
      chainEnd += length;
    } else {
      const offset = chainEnd - frames;
      const id = transitions[index - 1]!;
      const plate = isCinematic(id) ? cinematicPlate(id, frames / fps, frame) : null;
      const blended = plate ? `[${prefix}b${index}]` : out;
      graph.push(`${last}${steady}[${prefix}a${index}]`, `${labels[index]}${steady}[${prefix}c${index}]`);
      graph.push(`[${prefix}a${index}][${prefix}c${index}]xfade=transition=${TRANSITIONS[id].xfade}:duration=${(frames / fps).toFixed(4)}:offset=${(offset / fps).toFixed(4)}${blended}`);
      if (plate) {
        graph.push(`${plate},setpts=PTS+${(offset / fps).toFixed(4)}/TB[${prefix}p${index}]`);
        graph.push(`${blended}[${prefix}p${index}]overlay=eof_action=pass:format=auto,format=yuv420p${out}`);
      }
      chainEnd = offset + length;
    }
    last = out;
  }
  return { graph, out: last };
}
