/**
 * The director's camera from the music: where a music-video DP would move the camera on each shot, in
 * the camera library's moves (media/camera.ts), every move timed to the song.
 *
 *   drop / roll landing    the camera RUSHES IN and lands exactly on it: a wind-up rush (eases back
 *                          farther first, then charges in on the main character) when there is room
 *                          and the music climbs into it, a plain rush in otherwise; after a drop on a
 *                          charged song the camera is hit by every kick for two bars
 *   breakdown              the camera RUSHES OUT on it, then floats (hand-held drift)
 *   build                  a slow push-in across the build (tension rising with it)
 *   section start (lift)   a CLOSE punch-in on the downbeat for a bar: the chorus arrives in a close-up
 *   charged, no moment     camera hits on the strong kicks (snap zoom on sung shots: the face stays clear)
 *   soft moods             a slow push-in or an orbit; a rack focus opens a new section
 *   grooves                the frame breathes once per bar
 *   otherwise              a gentle hand-held drift: real footage never sits dead still
 *
 * Lip-synced shots keep the face readable: moves aim at the face, the amounts stay gentle, no shake.
 * At most three moves a shot, never two zoom moves fighting over the same seconds.
 */
import { HIT_MOVES, type CameraMove } from '../media/camera.js';
import { moodOf, type Mood } from './songFeel.js';
import type { SongAnalysis } from './polish.js';

const SOFT: ReadonlySet<Mood> = new Set(['tender', 'reflective', 'melancholic']);
const CHARGED: ReadonlySet<Mood> = new Set(['euphoric', 'driving', 'intense']);

/** Where the main character's face usually is in a generated shot (upper middle). */
export const FACE = { x: 0.5, y: 0.38 } as const;

const avg = (values: readonly number[]): number | undefined => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined);

/** The shot-local hit times a move follows (beats, bar lines, kicks) inside [from, to). */
export function hitsFor(sync: CameraMove['sync'], song: SongAnalysis, shotStart: number, from: number, to: number): number[] | undefined {
  if (sync === 'free') return undefined;
  const source = sync === 'beat' ? song.beats : sync === 'bar' ? song.downbeats : (song.kicks ?? []).filter((kick) => kick.strength >= 0.45).map((kick) => kick.time);
  const local = source.map((time) => +(time - shotStart).toFixed(3)).filter((time) => time >= from - 0.001 && time < to);
  // Kick runs can be dense (rolls): keep at least 120 ms between hits so each one reads.
  const spaced: number[] = [];
  for (const time of local) if (!spaced.length || time - spaced.at(-1)! >= 0.12) spaced.push(time);
  return spaced.slice(0, 96);
}

/** Refreshes the hits of every synced move on a shot (after the artist moved or re-timed one). */
export function resolveHits(moves: readonly CameraMove[], song: SongAnalysis, shotStart: number): CameraMove[] {
  return moves.map((move) => {
    if (move.sync === 'free') {
      const { hits: _hits, ...rest } = move;
      return rest;
    }
    const hits = hitsFor(move.sync, song, shotStart, move.start, move.end);
    return hits ? { ...move, hits } : move;
  });
}

export function planCamera(input: { start: number; length: number; lipSync: boolean; song: SongAnalysis; index: number }): CameraMove[] {
  const { start, length, lipSync, song } = input;
  const end = start + length;
  const local = (time: number): number => +(time - start).toFixed(2);
  const beat = song.bpm && song.bpm >= 40 && song.bpm <= 240 ? 60 / song.bpm : 0.5;
  const bar = beat * 4;
  const window = (from: number, to: number): number[] => song.arousal?.slice(Math.max(0, Math.floor(from / 0.5)), Math.max(0, Math.ceil(to / 0.5))) ?? [];
  const arousal = avg(window(start, end));
  const valence = avg(song.valence?.slice(Math.max(0, Math.floor(start / 0.5)), Math.max(0, Math.ceil(end / 0.5))) ?? []);
  const mood = arousal !== undefined && valence !== undefined ? moodOf(arousal, valence) : undefined;
  const gentle = (amount: number): number => +(lipSync ? Math.min(amount, 0.35) : amount).toFixed(2);
  const id = (kind: string, at: number): string => `cam-${kind}-${Math.round((start + at) * 100)}`.slice(0, 40);
  const moves: CameraMove[] = [];
  /** Seconds already taken by a zoom move (no two fight over the same stretch). */
  const taken: [number, number][] = [];
  const free = (from: number, to: number): boolean => !taken.some(([a, b]) => from < b && to > a);
  const add = (move: Omit<CameraMove, 'focus' | 'direction' | 'rate' | 'sync'> & Partial<Pick<CameraMove, 'focus' | 'direction' | 'rate' | 'sync'>>, zoom = true): boolean => {
    const from = Math.max(0, move.start);
    const to = Math.min(length, move.end);
    if (to - from < 0.2 || (zoom && !free(from, to))) return false;
    const full: CameraMove = { focus: FACE, direction: input.index % 2 ? 'left' : 'right', rate: 1 / bar, sync: 'free', ...move, start: +from.toFixed(2), end: +to.toFixed(2), auto: true };
    if (HIT_MOVES.includes(full.move)) {
      const hits = hitsFor(full.sync, song, start, full.start, full.end);
      if (!hits || hits.length < 2) return false;
      full.hits = hits;
    }
    moves.push(full);
    if (zoom) taken.push([from, to]);
    return true;
  };

  const inside = (time: number, margin = 0.5): boolean => time > start + margin && time < end - 0.2;
  // 1. The landings: drops and drum rolls landing inside the shot get the rush.
  const landings = (song.moments ?? [])
    .flatMap((moment): { at: number; kind: 'drop' | 'roll'; strength: number }[] => (moment.kind === 'drop' ? [{ at: moment.time, kind: 'drop' as const, strength: moment.strength }] : moment.kind === 'roll' && moment.until !== undefined ? [{ at: moment.until, kind: 'roll' as const, strength: moment.strength }] : []))
    .filter((landing) => inside(landing.at, 0.6))
    .sort((a, b) => b.strength - a.strength);
  for (const landing of landings.slice(0, 1)) {
    const at = local(landing.at);
    const room = Math.min(at, bar * 2);
    const climbing = (avg(window(landing.at - 3, landing.at)) ?? 0.5) < (avg(window(landing.at, landing.at + 2)) ?? 0.5);
    if (!lipSync && room >= 1.8 && climbing) {
      add({ id: id('windup', at), move: 'wind-up', start: at - Math.min(room, bar * 1.5), end: at, amount: +(0.45 + 0.4 * landing.strength).toFixed(2), why: `pulls back, then rushes in on the main character, landing on the ${landing.kind === 'drop' ? 'drop' : 'drum-roll landing'} at ${landing.at.toFixed(1)} s` });
    } else {
      add({ id: id('rushin', at), move: 'rush-in', start: at - Math.min(Math.max(0.6, room), bar), end: at, amount: gentle(0.4 + 0.45 * landing.strength), why: `rushes in, landing on the ${landing.kind === 'drop' ? 'drop' : 'drum-roll landing'} at ${landing.at.toFixed(1)} s` });
    }
    // After a drop on a charged song: the camera is hit by every kick for two bars.
    if (landing.kind === 'drop' && (arousal ?? 0) >= 0.55) {
      add({ id: id('kicks', at), move: lipSync ? 'snap-zoom' : 'shake-hit', start: at + 0.02, end: at + bar * 2, amount: gentle(0.55), sync: 'kick', why: `hit by every kick for two bars after the drop` }, false);
    }
  }
  // 2. A breakdown inside the shot: the camera rushes back out on it, then floats.
  const breakdown = (song.moments ?? []).find((moment) => moment.kind === 'breakdown' && inside(moment.time, 0.3));
  if (breakdown) {
    const at = local(breakdown.time);
    if (add({ id: id('rushout', at), move: 'rush-out', start: at, end: at + Math.min(bar, 1.6), amount: gentle(0.55), why: `rushes back out as the song strips back at ${breakdown.time.toFixed(1)} s` })) {
      add({ id: id('drift', at), move: 'drift', start: at + 0.4, end: length, amount: 0.35, why: 'floats after the breakdown' }, false);
    }
  }
  // 3. A build inside the shot: a slow push across it.
  const build = (song.moments ?? []).find((moment) => moment.kind === 'build' && moment.until !== undefined && moment.until > start + 1 && moment.time < end - 1);
  if (build && build.until !== undefined) add({ id: id('push', local(build.time)), move: 'push-in', start: local(Math.max(start, build.time)), end: local(Math.min(end, build.until)), amount: gentle(0.6), why: `pushes in as the song builds (${build.time.toFixed(1)}–${build.until.toFixed(1)} s)` });
  // 4. A section arriving with a lift (a chorus): a close punch-in on the downbeat for a bar.
  const section = song.sectionStarts.find((time) => inside(time, 0.4));
  if (section !== undefined) {
    const lift = (avg(window(section, section + 2)) ?? 0.5) - (avg(window(section - 3, section)) ?? 0.5);
    const downbeat = song.downbeats.find((time) => Math.abs(time - section) <= beat) ?? section;
    if (lift >= 0.08 && inside(downbeat, 0.3)) add({ id: id('close', local(downbeat)), move: 'close', start: local(downbeat), end: local(downbeat) + bar, amount: gentle(0.6), why: `punches in close as the new section lands at ${downbeat.toFixed(1)} s` });
    else if (mood && SOFT.has(mood) && inside(section, 0.2)) add({ id: id('rack', local(section)), move: 'rack-focus', start: local(section), end: local(section) + Math.min(1.5, bar), amount: 0.5, why: 'the lens pulls focus as the new section opens' }, false);
  }
  // 5. The shot's ground: what the camera does the rest of the time.
  if (moves.length < 2) {
    if (mood && CHARGED.has(mood)) {
      if (!add({ id: id('kicks', 0), move: lipSync ? 'snap-zoom' : 'shake-hit', start: 0.05, end: length - 0.05, amount: gentle(0.45), sync: 'kick', why: `${mood} passage: the camera rides the kicks` }, false)) {
        add({ id: id('push', 0), move: 'push-in', start: 0, end: length, amount: gentle(0.5), why: `${mood} passage: a steady push` });
      }
    } else if (mood && SOFT.has(mood)) {
      if (!lipSync && length >= 4 && input.index % 2 === 0) add({ id: id('orbit', 0), move: 'orbit', start: 0, end: length, amount: 0.4, why: `${mood} passage: a slow arc around the subject` });
      else add({ id: id('push', 0), move: 'push-in', start: 0, end: length, amount: 0.35, why: `${mood} passage: a slow push in` });
    } else if (mood === 'brooding' && !lipSync) {
      add({ id: id('dutch', 0), move: 'dutch-roll', start: 0, end: Math.min(length, bar * 2), amount: 0.35, why: 'brooding passage: the frame tilts into unease' }, false);
      add({ id: id('drift', 0), move: 'drift', start: 0, end: length, amount: 0.4, why: 'hand-held operator' }, false);
    } else if (song.bpm && (arousal ?? 0) >= 0.4) {
      add({ id: id('breathe', 0), move: 'breathe', start: 0, end: length, amount: 0.45, rate: +(1 / bar).toFixed(3), why: `the frame breathes once a bar with the groove (${Math.round(song.bpm)} BPM)` });
    } else {
      add({ id: id('drift', 0), move: 'drift', start: 0, end: length, amount: 0.3, why: 'a gentle hand-held float: real footage never sits dead still' }, false);
    }
  }
  return moves.sort((a, b) => a.start - b.start).slice(0, 3);
}
